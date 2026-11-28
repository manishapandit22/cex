import type { PrismaClient } from '@cex/db';
import type { Operation, OrderStatusName } from './project.js';

/** Applies one batch of operations atomically: all of them, or none. */
export interface ProjectionStore {
  apply(operations: Operation[]): Promise<void>;
  /** Rejects when the database cannot be reached, which tells an outage from a bad event. */
  ping(): Promise<void>;
}

/**
 * Postgres projection. The write rules that make replay safe live here:
 *  - inserts skip rows that exist (the unique keys decide what "exists" means);
 *  - Order and Balance only move forward: a write older than what is stored changes nothing.
 */
export class PrismaStore implements ProjectionStore {
  private readonly assetIds = new Map<string, string>();

  constructor(private readonly prisma: PrismaClient) {}

  private async assetId(tx: Pick<PrismaClient, 'asset'>, symbol: string): Promise<string> {
    const cached = this.assetIds.get(symbol);
    if (cached) return cached;
    const asset = await tx.asset.findUnique({ where: { symbol }, select: { id: true } });
    if (!asset) throw new Error(`Unknown asset ${symbol}.`);
    this.assetIds.set(symbol, asset.id);
    return asset.id;
  }

  async ping(): Promise<void> {
    await this.prisma.$queryRaw`SELECT 1`;
  }

  async apply(operations: Operation[]): Promise<void> {
    if (operations.length === 0) return;
    await this.prisma.$transaction(async (tx) => {
      for (const op of operations) {
        switch (op.kind) {
          case 'order-accepted':
            await tx.order.createMany({
              skipDuplicates: true,
              data: [{
                id: op.id, userId: op.userId, clientOrderId: op.clientOrderId, market: op.market, side: op.side, type: op.type,
                price: op.price, quantity: op.quantity, quoteQuantity: op.quoteQuantity, postOnly: op.postOnly, ioc: op.ioc,
                status: 'NEW', engineSeq: op.engineSeq, createdAt: new Date(op.at),
              }],
            });
            break;
          case 'order-state':
            await tx.order.updateMany({
              where: { id: op.id, engineSeq: { lt: op.engineSeq } },
              data: { status: op.status, filledQuantity: op.filledQuantity, engineSeq: op.engineSeq, rejectReason: op.rejectReason },
            });
            break;
          case 'trade':
            // Fees are unknown until the FEE ledger entries arrive; trade-fee fills them in.
            await tx.trade.createMany({
              skipDuplicates: true,
              data: [{
                id: op.engineSeq.toString(), createdAt: new Date(op.at), engineSeq: op.engineSeq, market: op.market,
                price: op.price, quantity: op.quantity, makerOrderId: op.makerOrderId, takerOrderId: op.takerOrderId,
                makerUserId: op.makerUserId, takerUserId: op.takerUserId, takerSide: op.takerSide, makerFee: 0n, takerFee: 0n,
              }],
            });
            break;
          case 'trade-fee':
            await tx.trade.updateMany({
              where: { makerOrderId: op.makerOrderId, takerOrderId: op.takerOrderId, makerUserId: op.userId },
              data: { makerFee: op.fee },
            });
            await tx.trade.updateMany({
              where: { makerOrderId: op.makerOrderId, takerOrderId: op.takerOrderId, takerUserId: op.userId },
              data: { takerFee: op.fee },
            });
            break;
          case 'balance': {
            const assetId = await this.assetId(tx, op.asset);
            // One statement so the "only if newer" test and the write cannot be separated by another writer.
            await tx.$executeRaw`
              INSERT INTO "Balance" ("id", "userId", "assetId", "available", "locked", "lastEngineSeq")
              VALUES (gen_random_uuid()::text, ${op.userId}, ${assetId}, ${op.available}, ${op.locked}, ${op.engineSeq})
              ON CONFLICT ("userId", "assetId") DO UPDATE
                SET "available" = EXCLUDED."available", "locked" = EXCLUDED."locked", "lastEngineSeq" = EXCLUDED."lastEngineSeq"
                WHERE "Balance"."lastEngineSeq" < EXCLUDED."lastEngineSeq"`;
            break;
          }
          case 'ledger':
            await tx.ledgerEntry.createMany({
              skipDuplicates: true,
              data: [{
                userId: op.userId, asset: op.asset, delta: op.delta, reason: op.reason, refId: op.refId,
                engineSeq: op.engineSeq, createdAt: new Date(op.at),
              }],
            });
            break;
          case 'withdrawal-completed':
            await tx.withdrawal.updateMany({
              where: { id: op.id, status: { not: 'COMPLETED' } },
              data: { status: 'COMPLETED', decidedAt: new Date(op.at) },
            });
            break;
        }
      }
    });
  }
}

interface MemoryOrder {
  id: string; userId: string; status: OrderStatusName; filledQuantity: bigint; engineSeq: bigint; rejectReason: string | null;
  [field: string]: unknown;
}

/** The same rules over plain maps, so the projection's behaviour can be tested without a database. */
export class MemoryStore implements ProjectionStore {
  readonly orders = new Map<string, MemoryOrder>();
  readonly trades = new Map<string, { makerFee: bigint; takerFee: bigint; makerUserId: string; takerUserId: string; makerOrderId: string; takerOrderId: string; [field: string]: unknown }>();
  readonly balances = new Map<string, { available: bigint; locked: bigint; lastEngineSeq: bigint }>();
  readonly ledger = new Map<string, { delta: bigint; refId: string | null; [field: string]: unknown }>();
  readonly withdrawals = new Map<string, { status: string }>();

  async ping(): Promise<void> {}

  async apply(operations: Operation[]): Promise<void> {
    for (const op of operations) {
      switch (op.kind) {
        case 'order-accepted':
          if (!this.orders.has(op.id)) {
            const fields: Record<string, unknown> = { ...op };
            delete fields.kind;
            delete fields.at;
            this.orders.set(op.id, { ...fields, id: op.id, userId: op.userId, engineSeq: op.engineSeq, status: 'NEW', filledQuantity: 0n, rejectReason: null });
          }
          break;
        case 'order-state': {
          const order = this.orders.get(op.id);
          if (order && order.engineSeq < op.engineSeq) {
            order.status = op.status;
            order.filledQuantity = op.filledQuantity;
            order.engineSeq = op.engineSeq;
            order.rejectReason = op.rejectReason;
          }
          break;
        }
        case 'trade': {
          const key = op.engineSeq.toString();
          if (!this.trades.has(key)) {
            const fields: Record<string, unknown> = { ...op };
            delete fields.kind;
            this.trades.set(key, {
              ...fields, makerOrderId: op.makerOrderId, takerOrderId: op.takerOrderId,
              makerUserId: op.makerUserId, takerUserId: op.takerUserId, makerFee: 0n, takerFee: 0n,
            });
          }
          break;
        }
        case 'trade-fee':
          for (const trade of this.trades.values()) {
            if (trade.makerOrderId !== op.makerOrderId || trade.takerOrderId !== op.takerOrderId) continue;
            if (trade.makerUserId === op.userId) trade.makerFee = op.fee;
            if (trade.takerUserId === op.userId) trade.takerFee = op.fee;
          }
          break;
        case 'balance': {
          const key = `${op.userId}|${op.asset}`;
          const current = this.balances.get(key);
          if (!current || current.lastEngineSeq < op.engineSeq) {
            this.balances.set(key, { available: op.available, locked: op.locked, lastEngineSeq: op.engineSeq });
          }
          break;
        }
        case 'ledger': {
          const key = `${op.engineSeq}|${op.userId}|${op.asset}|${op.reason}`;
          if (!this.ledger.has(key)) this.ledger.set(key, { delta: op.delta, refId: op.refId, userId: op.userId, asset: op.asset, reason: op.reason });
          break;
        }
        case 'withdrawal-completed': {
          const withdrawal = this.withdrawals.get(op.id);
          if (withdrawal) withdrawal.status = 'COMPLETED';
          break;
        }
      }
    }
  }
}
