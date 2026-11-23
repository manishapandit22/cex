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
  /** commandId and (userId, clientOrderId) keys mapped to the events first produced. */
  idempotency: Map<string, Event[]>;
  /** Sequence number of the last event produced. */
  seq: bigint;
  balances: BalanceManager;
  /** Debug mode (ENGINE_ASSERT): verify book invariants after every command. */
  assertInvariants: boolean;
}

export const MAX_IDEMPOTENCY_ENTRIES = 1_000_000;

export interface CreateStateOptions {
  balances?: BalanceManager;
  assertInvariants?: boolean;
}

export function createState(options: CreateStateOptions = {}): EngineState {
  return {
    markets: new Map(),
    idempotency: new Map(),
    seq: 0n,
    balances: options.balances ?? new Ledger(),
    assertInvariants: options.assertInvariants ?? false,
  };
}

export function recall(state: EngineState, keys: string[]): Event[] | undefined {
  for (const key of keys) {
    const events = state.idempotency.get(key);
    if (events) return events;
  }
  return undefined;
}

/** Remembers the outcome under every key, evicting the oldest entries beyond the cap. */
export function remember(state: EngineState, keys: string[], events: Event[]): void {
  for (const key of keys) state.idempotency.set(key, events);
  while (state.idempotency.size > MAX_IDEMPOTENCY_ENTRIES) {
    const oldest = state.idempotency.keys().next().value;
    if (oldest === undefined) break;
    state.idempotency.delete(oldest);
  }
}
