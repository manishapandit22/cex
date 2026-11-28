import { createHash } from 'node:crypto';
import type { Event, MarketStatus } from '@cex/types';
import { Book, type BookSnapshot } from '../book/index.js';
import { createState, Ledger, IDEMPOTENCY_WINDOW_MS, type EngineState, type LedgerSnapshot } from '../engine/index.js';

interface MarketConfigJson {
  symbol: string; baseAsset: string; quoteAsset: string;
  tickSize: string; lotSize: string; minNotional: string;
  makerFeeBps: number; takerFeeBps: number; status: MarketStatus;
}

/** One group of idempotency keys that share the events they first produced. */
interface IdempotencyGroup { keys: string[]; at: number; events: Event[]; }

/** JSON-safe form of the whole engine state: books, balances, fee account, idempotency window, seq, markets. */
export interface StateSnapshot {
  seq: string;
  markets: Array<{ config: MarketConfigJson; book: BookSnapshot }>;
  ledger: LedgerSnapshot;
  idempotency: IdempotencyGroup[];
}

export function serializeState(state: EngineState): StateSnapshot {
  if (!(state.balances instanceof Ledger)) throw new Error('Only a Ledger can be persisted.');
  const markets = [...state.markets.values()]
    .sort((a, b) => (a.config.symbol < b.config.symbol ? -1 : 1))
    .map(({ config, book }) => ({
      config: {
        symbol: config.symbol, baseAsset: config.baseAsset, quoteAsset: config.quoteAsset,
        tickSize: config.tickSize.toString(), lotSize: config.lotSize.toString(), minNotional: config.minNotional.toString(),
        makerFeeBps: config.makerFeeBps, takerFeeBps: config.takerFeeBps, status: config.status,
      },
      book: book.snapshot(),
    }));
  // Keys written together share one events array; store it once. Map order is age order and is kept.
  const groups: IdempotencyGroup[] = [];
  let current: IdempotencyGroup | undefined;
  for (const [key, entry] of state.idempotency) {
    if (current && current.events === entry.events && current.at === entry.at) current.keys.push(key);
    else {
      current = { keys: [key], at: entry.at, events: entry.events };
      groups.push(current);
    }
  }
  return { seq: state.seq.toString(), markets, ledger: state.balances.snapshot(), idempotency: groups };
}

export function restoreState(snapshot: StateSnapshot, assertInvariants = false): EngineState {
  const state = createState({ balances: Ledger.restore(snapshot.ledger), assertInvariants });
  state.seq = BigInt(snapshot.seq);
  for (const { config, book } of snapshot.markets) {
    state.markets.set(config.symbol, {
      config: {
        ...config, tickSize: BigInt(config.tickSize), lotSize: BigInt(config.lotSize), minNotional: BigInt(config.minNotional),
      },
      book: Book.restore(book),
    });
  }
  for (const group of snapshot.idempotency) {
    for (const key of group.keys) state.idempotency.set(key, { events: group.events, at: group.at });
  }
  const oldest = state.idempotency.values().next().value;
  state.idempotencyExpiresAt = oldest ? oldest.at + IDEMPOTENCY_WINDOW_MS : Number.POSITIVE_INFINITY;
  return state;
}

/** SHA-256 of the canonical serialized state. Equal hashes mean equal books, balances, seq and idempotency window. */
export function stateHash(state: EngineState): string {
  return createHash('sha256').update(JSON.stringify(serializeState(state))).digest('hex');
}
