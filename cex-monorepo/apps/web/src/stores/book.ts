import { create } from 'zustand';
import type { DepthSnapshotFrame, DepthUpdateFrame } from '@cex/types';
import type { DepthEvent } from '@/lib/ws';

/** price -> quantity, both scaled strings. A level with quantity "0" does not exist. */
export type Levels = Map<string, string>;

export interface BookData {
  seq: number | null;
  bids: Levels;
  asks: Levels;
  /** Prices whose level changed in the last update, for the brief highlight. */
  changed: ReadonlySet<string>;
}

export const emptyBook = (): BookData => ({ seq: null, bids: new Map(), asks: new Map(), changed: new Set() });

const toLevels = (rows: [string, string][]): Levels => new Map(rows.filter(([, quantity]) => quantity !== '0'));

export function applySnapshot(frame: DepthSnapshotFrame): BookData {
  return { seq: frame.seq, bids: toLevels(frame.b), asks: toLevels(frame.a), changed: new Set() };
}

/** Applies one update to a copy; the previous book is untouched so React can compare. */
export function applyUpdate(book: BookData, frame: DepthUpdateFrame): BookData {
  const bids = new Map(book.bids);
  const asks = new Map(book.asks);
  const changed = new Set<string>();
  const merge = (levels: Levels, rows: [string, string][]): void => {
    for (const [price, quantity] of rows) {
      if (quantity === '0') levels.delete(price);
      else levels.set(price, quantity);
      changed.add(price);
    }
  };
  merge(bids, frame.b);
  merge(asks, frame.a);
  return { seq: frame.seq, bids, asks, changed };
}

const compare = (a: string, b: string): number => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);

export interface BookRow {
  price: string;
  quantity: string;
  /** Running total from the best price outwards, as scaled quantity. */
  cumulative: string;
}

/**
 * The best `n` levels per side with running totals. Asks are returned best (lowest) first; the order book shows
 * them reversed so the best ask sits next to the spread.
 */
export function topLevels(book: BookData, n: number): { bids: BookRow[]; asks: BookRow[]; spread: string | null } {
  const side = (levels: Levels, order: 1 | -1): BookRow[] => {
    let total = 0n;
    return [...levels].sort(([a], [b]) => order * compare(a, b)).slice(0, n).map(([price, quantity]) => {
      total += BigInt(quantity);
      return { price, quantity, cumulative: total.toString() };
    });
  };
  const bids = side(book.bids, -1);
  const asks = side(book.asks, 1);
  const bestBid = bids[0];
  const bestAsk = asks[0];
  return { bids, asks, spread: bestBid && bestAsk ? (BigInt(bestAsk.price) - BigInt(bestBid.price)).toString() : null };
}

interface BookState {
  market: string | null;
  book: BookData;
  /** True once a snapshot has arrived and no resync is pending. */
  synced: boolean;
  setMarket(market: string | null): void;
  onEvent(event: DepthEvent): void;
}

export const useBook = create<BookState>()((set, get) => ({
  market: null,
  book: emptyBook(),
  synced: false,
  setMarket: (market) => set({ market, book: emptyBook(), synced: false }),
  onEvent(event) {
    if (event.kind === 'snapshot') set({ book: applySnapshot(event.frame), synced: true });
    else if (event.kind === 'update') set({ book: applyUpdate(get().book, event.frame) });
    else set({ synced: false });
  },
}));
