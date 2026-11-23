import type { EventType, Side } from '@cex/types';
import type { Book } from '../book/index.js';
import type { BalanceManager } from './balances.js';

/** An event before the runner's sequence number and timestamp are applied. */
export interface Draft {
  type: EventType;
  data: Record<string, unknown>;
}

export function draft(type: EventType, data: Record<string, unknown>): Draft {
  return { type, data };
}

/** Scaled amounts travel as decimal strings so events are JSON-safe as they are. */
export function str(value: bigint): string {
  return value.toString();
}

/** Current total at a price level (0 when the level no longer exists). */
export function depthDelta(book: Book, market: string, side: Side, price: bigint): Draft {
  const levels = side === 'BUY' ? book.bids : book.asks;
  return draft('DEPTH_DELTA', { market, side, price: str(price), quantity: str(levels.getLevel(price)?.totalQuantity ?? 0n) });
}

/** One BALANCE_UPDATED per (user, asset) whose balance really changed: absolute values plus the reasons. */
export function balanceDrafts(balances: BalanceManager): Draft[] {
  return balances.drainChanges().map((change) => draft('BALANCE_UPDATED', {
    userId: change.userId, asset: change.asset, available: str(change.available), locked: str(change.locked),
    entries: change.entries.map((entry) => ({ delta: str(entry.delta), reason: entry.reason, refId: entry.refId })),
  }));
}
