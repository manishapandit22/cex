import type { Event } from '@cex/types';
import { Book } from '../book/index.js';
import type { BalanceManager } from './balances.js';
import { Ledger } from './ledger.js';
import type { MarketConfigState } from './types.js';

export interface EngineMarket {
  config: MarketConfigState;
  book: Book;
}

export interface EngineState {
  markets: Map<string, EngineMarket>;
  /**
   * commandId and (userId, clientOrderId) keys mapped to the events first produced and the engine time
   * they were first seen. Insertion order is age order, so eviction only ever looks at the front.
   */
  idempotency: Map<string, IdempotencyEntry>;
  /** Engine time at which the oldest idempotency entry leaves the window; nothing is scanned before then. */
  idempotencyExpiresAt: number;
  /** Sequence number of the last event produced. */
  seq: bigint;
  balances: BalanceManager;
  /** Debug mode (ENGINE_ASSERT): verify book invariants after every command. */
  assertInvariants: boolean;
}

export interface IdempotencyEntry {
  events: Event[];
  at: number;
}

/** Section 8 step 4: the window holds 24 hours or 1M entries, whichever is reached first. */
export const MAX_IDEMPOTENCY_ENTRIES = 1_000_000;
export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface CreateStateOptions {
  balances?: BalanceManager;
  assertInvariants?: boolean;
}

export function createState(options: CreateStateOptions = {}): EngineState {
  return {
    markets: new Map(),
    idempotency: new Map(),
    idempotencyExpiresAt: Number.POSITIVE_INFINITY,
    seq: 0n,
    balances: options.balances ?? new Ledger(),
    assertInvariants: options.assertInvariants ?? false,
  };
}

export function recall(state: EngineState, keys: string[]): Event[] | undefined {
  for (const key of keys) {
    const entry = state.idempotency.get(key);
    if (entry) return entry.events;
  }
  return undefined;
}

/**
 * Remembers the outcome under every key not already known, then evicts entries that are older than the
 * window or beyond the cap. Known keys keep their first-seen time so the map stays in age order.
 */
export function remember(state: EngineState, keys: string[], events: Event[], now: number): void {
  const { idempotency } = state;
  for (const key of keys) {
    if (idempotency.has(key)) continue;
    if (idempotency.size === 0) state.idempotencyExpiresAt = now + IDEMPOTENCY_WINDOW_MS;
    idempotency.set(key, { events, at: now });
  }
  // Called once per command, so the common case must not touch the map: only scan when something is due.
  if (idempotency.size <= MAX_IDEMPOTENCY_ENTRIES && now <= state.idempotencyExpiresAt) return;
  const cutoff = now - IDEMPOTENCY_WINDOW_MS;
  state.idempotencyExpiresAt = Number.POSITIVE_INFINITY;
  for (const [key, entry] of idempotency) {
    if (idempotency.size <= MAX_IDEMPOTENCY_ENTRIES && entry.at >= cutoff) {
      state.idempotencyExpiresAt = entry.at + IDEMPOTENCY_WINDOW_MS;
      break;
    }
    idempotency.delete(key);
  }
}
