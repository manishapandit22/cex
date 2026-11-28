import type { Event } from '@cex/types';

/** Accounts that belong to the exchange, not to a User row (the fee account). They have no Balance row. */
export const isSystemAccount = (userId: string): boolean => userId.startsWith('system:');

export type OrderStatusName = 'NEW' | 'OPEN' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELLED' | 'REJECTED';
export type LedgerReasonName = 'DEPOSIT' | 'WITHDRAWAL' | 'TRADE' | 'FEE' | 'LOCK' | 'UNLOCK' | 'ADJUSTMENT';

/** One idempotent write. Every operation is safe to apply any number of times, in any order across batches. */
export type Operation =
  | {
      kind: 'order-accepted'; id: string; userId: string; clientOrderId: string | null; market: string;
      side: 'BUY' | 'SELL'; type: 'LIMIT' | 'MARKET'; price: bigint | null; quantity: bigint; quoteQuantity: bigint | null;
      postOnly: boolean; ioc: boolean; engineSeq: bigint; at: number;
    }
  | { kind: 'order-state'; id: string; status: OrderStatusName; filledQuantity: bigint; engineSeq: bigint; rejectReason: string | null }
  | {
      kind: 'trade'; engineSeq: bigint; at: number; market: string; price: bigint; quantity: bigint;
      makerOrderId: string; takerOrderId: string; makerUserId: string; takerUserId: string; takerSide: 'BUY' | 'SELL';
    }
  /** Backfills the fee of a trade from the FEE ledger entry that settled it. Absolute, so repeatable. */
  | { kind: 'trade-fee'; makerOrderId: string; takerOrderId: string; userId: string; fee: bigint }
  | { kind: 'balance'; userId: string; asset: string; available: bigint; locked: bigint; engineSeq: bigint }
  | {
      kind: 'ledger'; engineSeq: bigint; at: number; userId: string; asset: string; delta: bigint;
      reason: LedgerReasonName; refId: string | null;
    }
  | { kind: 'withdrawal-completed'; id: string; at: number };

const text = (value: unknown): string => String(value);
const big = (value: unknown): bigint => BigInt(text(value));
const bigOrNull = (value: unknown): bigint | null => (value === null || value === undefined ? null : big(value));

function ledgerOperations(event: Event, engineSeq: bigint): Operation[] {
  const { data } = event;
  const userId = text(data.userId);
  const asset = text(data.asset);
  const operations: Operation[] = [];
  const entries = (data.entries ?? []) as Array<{ delta: string; reason: LedgerReasonName; refId: string }>;

  // The table's unique key is (engineSeq, userId, asset, reason), and one event can carry several entries with
  // the same reason (a taker's fills each credit the same asset). They are summed so none is dropped; the
  // total still reconciles with the balance. refId is kept only when every entry shares it.
  const byReason = new Map<LedgerReasonName, { delta: bigint; refIds: Set<string> }>();
  for (const entry of entries) {
    const total = byReason.get(entry.reason) ?? { delta: 0n, refIds: new Set<string>() };
    total.delta += BigInt(entry.delta);
    total.refIds.add(entry.refId);
    byReason.set(entry.reason, total);

    if (entry.reason === 'FEE' && BigInt(entry.delta) < 0n && entry.refId.includes(':')) {
      const [makerOrderId, takerOrderId] = entry.refId.split(':') as [string, string];
      operations.push({ kind: 'trade-fee', makerOrderId, takerOrderId, userId, fee: -BigInt(entry.delta) });
    }
    if (entry.reason === 'WITHDRAWAL') operations.push({ kind: 'withdrawal-completed', id: entry.refId, at: event.ts });
  }
  for (const [reason, total] of byReason) {
    operations.push({
      kind: 'ledger', engineSeq, at: event.ts, userId, asset, delta: total.delta, reason,
      refId: total.refIds.size === 1 ? [...total.refIds][0]! : null,
    });
  }
  if (!isSystemAccount(userId)) {
    operations.push({ kind: 'balance', userId, asset, available: big(data.available), locked: big(data.locked), engineSeq });
  }
  return operations;
}

/**
 * Turns engine events into writes, in event order. Events that the database does not mirror (rejections,
 * depth, market status) produce nothing: rejected orders never existed as far as the Order table is concerned.
 */
export function toOperations(events: Event[]): Operation[] {
  const operations: Operation[] = [];
  for (const event of events) {
    const { data } = event;
    const engineSeq = BigInt(event.engineSeq);
    switch (event.type) {
      case 'ORDER_ACCEPTED':
        operations.push({
          kind: 'order-accepted', id: text(data.orderId), userId: text(data.userId),
          clientOrderId: data.clientOrderId === null || data.clientOrderId === undefined ? null : text(data.clientOrderId),
          market: text(data.market), side: data.side as 'BUY' | 'SELL', type: data.type as 'LIMIT' | 'MARKET',
          price: bigOrNull(data.price),
          // A market buy is sized in quote currency and has no quantity; the column is not nullable.
          quantity: bigOrNull(data.quantity) ?? 0n, quoteQuantity: bigOrNull(data.quoteQuantity),
          postOnly: data.postOnly === true, ioc: data.ioc === true, engineSeq, at: event.ts,
        });
        break;
      case 'ORDER_PLACED':
      case 'ORDER_UPDATED':
        operations.push({
          kind: 'order-state', id: text(data.orderId), status: text(data.status) as OrderStatusName,
          filledQuantity: big(data.filledQuantity), engineSeq, rejectReason: null,
        });
        break;
      case 'ORDER_CANCELLED':
        operations.push({
          kind: 'order-state', id: text(data.orderId), status: 'CANCELLED',
          filledQuantity: big(data.filledQuantity), engineSeq, rejectReason: text(data.reason),
        });
        break;
      case 'TRADE':
        operations.push({
          kind: 'trade', engineSeq, at: event.ts, market: text(data.market), price: big(data.price), quantity: big(data.quantity),
          makerOrderId: text(data.makerOrderId), takerOrderId: text(data.takerOrderId),
          makerUserId: text(data.makerUserId), takerUserId: text(data.takerUserId), takerSide: data.takerSide as 'BUY' | 'SELL',
        });
        break;
      case 'BALANCE_UPDATED':
        operations.push(...ledgerOperations(event, engineSeq));
        break;
      default:
        break;
    }
  }
  return operations;
}
