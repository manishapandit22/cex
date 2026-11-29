import {
  CHAN, KEY, type BalanceUpdateFrame, type DepthSnapshot, type DepthUpdateFrame, type Event, type OrderUpdateFrame,
  type TickerFrame, type TickerSnapshot, type TradeFrame,
} from '@cex/types';
import { CandleBuilder, type CandlesJson } from './candles.js';
import { DepthBook, type DepthJson, type Levels } from './depth.js';
import { RollingStats, type StatsJson } from './stats.js';

/** What the service must do in Redis. The state machine never talks to Redis itself. */
export type Publication =
  | { kind: 'publish'; channel: string; payload: string }
  | { kind: 'set'; key: string; value: string };

export interface MarketDataOptions {
  /** Levels per side in the depth:{market} snapshot. */
  depthLevels?: number;
  /** Step 4: depth deltas are batched into windows of this length. */
  depthWindowMs?: number;
  /** Step 5: the ticker is republished at least this often. */
  tickerEveryMs?: number;
}

interface MarketState {
  book: DepthBook;
  /** Sequence of the last depthUpdate frame published. */
  seq: number;
  /** Level changes waiting for the window to close: "SIDE|price" to the newest total. */
  pending: Map<string, ['BUY' | 'SELL', bigint, bigint]>;
  pendingSince: number;
  stats: RollingStats;
  candles: CandleBuilder;
  tickerDirty: boolean;
  lastTickerAt: number;
}

export interface Checkpoint {
  lastEngineSeq: string;
  markets: Record<string, { book: DepthJson; seq: number; stats: StatsJson; candles: CandlesJson }>;
}

const publish = (channel: string, frame: unknown): Publication => ({ kind: 'publish', channel, payload: JSON.stringify(frame) });
const isSystem = (userId: string): boolean => userId.startsWith('system:');

/**
 * Market data (Phase 12) as a state machine: engine events in, Redis writes out.
 *  - Depth: a mirror per market from DEPTH_DELTA, published as batched, strictly increasing `seq` frames, with a
 *    top-N snapshot stored at the same `seq` each time a frame goes out.
 *  - Trades, tickers and candles from TRADE.
 *  - Private order and balance frames for each user.
 * Events at or below the last engineSeq seen are ignored, so re-reading part of the stream after a restart
 * cannot count a trade twice. Time comes in as an argument; the machine reads no clock.
 */
export class MarketData {
  private readonly markets = new Map<string, MarketState>();
  private lastEngineSeq = 0n;
  private readonly depthLevels: number;
  private readonly depthWindowMs: number;
  private readonly tickerEveryMs: number;

  constructor(options: MarketDataOptions = {}) {
    this.depthLevels = options.depthLevels ?? 50;
    this.depthWindowMs = options.depthWindowMs ?? 100;
    this.tickerEveryMs = options.tickerEveryMs ?? 1000;
  }

  private market(symbol: string): MarketState {
    let state = this.markets.get(symbol);
    if (!state) {
      state = {
        book: new DepthBook(), seq: 0, pending: new Map(), pendingSince: 0, stats: new RollingStats(),
        candles: new CandleBuilder(symbol), tickerDirty: false, lastTickerAt: 0,
      };
      this.markets.set(symbol, state);
    }
    return state;
  }

  /** Applies events in order and returns what can go out now: trades, candles and private frames. */
  handle(events: Event[], now: number): Publication[] {
    const out: Publication[] = [];
    for (const event of events) {
      const seq = BigInt(event.engineSeq);
      if (seq <= this.lastEngineSeq) continue;
      this.lastEngineSeq = seq;
      const { data } = event;
      switch (event.type) {
        case 'DEPTH_DELTA': {
          const state = this.market(String(data.market));
          const side = data.side as 'BUY' | 'SELL';
          const price = BigInt(String(data.price));
          const quantity = BigInt(String(data.quantity));
          state.book.apply(side, price, quantity);
          if (state.pending.size === 0) state.pendingSince = now;
          state.pending.set(`${side}|${price}`, [side, price, quantity]);
          break;
        }
        case 'TRADE': {
          const symbol = String(data.market);
          const state = this.market(symbol);
          const price = BigInt(String(data.price));
          const quantity = BigInt(String(data.quantity));
          state.stats.add(price, quantity, event.ts);
          state.tickerDirty = true;
          const trade: TradeFrame = {
            e: 'trade', s: symbol, p: price.toString(), q: quantity.toString(), t: event.ts, m: data.takerSide === 'SELL',
          };
          out.push(publish(CHAN.trade(symbol), trade));
          for (const frame of state.candles.add(price, quantity, event.ts)) out.push(publish(CHAN.kline(frame.i, symbol), frame));
          break;
        }
        case 'ORDER_ACCEPTED':
        case 'ORDER_PLACED':
        case 'ORDER_UPDATED':
        case 'ORDER_CANCELLED':
        case 'ORDER_REJECTED': {
          const frame = this.orderFrame(event);
          if (frame) out.push(publish(CHAN.user(String(data.userId)), frame));
          break;
        }
        case 'BALANCE_UPDATED': {
          const userId = String(data.userId);
          if (isSystem(userId)) break;
          const frame: BalanceUpdateFrame = { e: 'balanceUpdate', asset: String(data.asset), available: String(data.available), locked: String(data.locked) };
          out.push(publish(CHAN.user(userId), frame));
          break;
        }
        default:
          break;
      }
    }
    return out;
  }

  private orderFrame(event: Event): OrderUpdateFrame | null {
    const { data } = event;
    if (typeof data.orderId !== 'string' || typeof data.userId !== 'string') return null; // a rejection that names no order
    const base = { e: 'orderUpdate' as const, orderId: data.orderId, market: String(data.market) };
    switch (event.type) {
      case 'ORDER_ACCEPTED': return { ...base, status: 'NEW', filledQuantity: '0' };
      case 'ORDER_REJECTED': return { ...base, status: 'REJECTED', filledQuantity: '0', reason: String(data.rejectCode) };
      case 'ORDER_CANCELLED': return { ...base, status: 'CANCELLED', filledQuantity: String(data.filledQuantity), reason: String(data.reason) };
      default: return { ...base, status: String(data.status), filledQuantity: String(data.filledQuantity) };
    }
  }

  /**
   * Call after every batch and on a timer. Closes depth windows that are due, republishes tickers (on a trade,
   * or when a second has passed) and closes candles whose time is over.
   */
  tick(now: number): Publication[] {
    const out: Publication[] = [];
    for (const [symbol, state] of this.markets) {
      if (state.pending.size > 0 && now - state.pendingSince >= this.depthWindowMs) out.push(...this.flushDepth(symbol, state));
      if (state.stats.last !== null && (state.tickerDirty || now - state.lastTickerAt >= this.tickerEveryMs)) {
        const stats = state.stats.stats(now);
        const snapshot: TickerSnapshot = {
          market: symbol, last: String(stats.last), open24h: String(stats.open), high24h: String(stats.high),
          low24h: String(stats.low), volume24h: stats.volume.toString(), ts: now,
        };
        const ticker: TickerFrame = { e: 'ticker', ...snapshot };
        out.push({ kind: 'set', key: KEY.ticker(symbol), value: JSON.stringify(snapshot) }, publish(CHAN.ticker(symbol), ticker));
        state.tickerDirty = false;
        state.lastTickerAt = now;
      }
      for (const frame of state.candles.closeDue(now)) out.push(publish(CHAN.kline(frame.i, symbol), frame));
    }
    return out;
  }

  private flushDepth(symbol: string, state: MarketState): Publication[] {
    const bids: Levels = [];
    const asks: Levels = [];
    const changes = [...state.pending.values()].sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [side, price, quantity] of changes) (side === 'BUY' ? bids : asks).push([price.toString(), quantity.toString()]);
    bids.reverse(); // best (highest) bid first
    state.pending.clear();
    state.seq += 1;
    const frame: DepthUpdateFrame = { e: 'depthUpdate', seq: state.seq, s: symbol, b: bids, a: asks };
    const top = state.book.top(this.depthLevels);
    const snapshot: DepthSnapshot = { market: symbol, seq: state.seq, bids: top.bids, asks: top.asks };
    // Snapshot first: a client that reads it and then sees this frame has the same seq and applies nothing twice.
    return [{ kind: 'set', key: KEY.depth(symbol), value: JSON.stringify(snapshot) }, publish(CHAN.depth(symbol), frame)];
  }

  /** True when no depth change is waiting, which is the only moment a checkpoint is consistent. */
  get settled(): boolean {
    for (const state of this.markets.values()) if (state.pending.size > 0) return false;
    return true;
  }

  get lastSeq(): bigint { return this.lastEngineSeq; }

  checkpoint(): Checkpoint {
    if (!this.settled) throw new Error('Cannot checkpoint with depth changes pending.');
    const markets: Checkpoint['markets'] = {};
    for (const [symbol, state] of this.markets) {
      markets[symbol] = { book: state.book.toJSON(), seq: state.seq, stats: state.stats.toJSON(), candles: state.candles.toJSON() };
    }
    return { lastEngineSeq: this.lastEngineSeq.toString(), markets };
  }

  /**
   * The state market data would have if it had followed an engine whose books look like this, for starting it after the
   * engine was restored and the Redis streams were reset (the mirror it kept is gone and the events that built it are
   * not coming back). Each book is a list of `[price, quantity]` levels, scaled integers as decimal strings.
   *
   * It restores the order books only. Depth works at once; the 24 hour statistics and the open candles start empty and
   * fill as trades happen (finished candles are read from Postgres, which is not affected). `lastEngineSeq` is the
   * engine's sequence at the restore point, so events from before it are ignored and everything after is applied.
   */
  static checkpointFromBooks(books: Array<{ market: string; bids: Array<[string, string]>; asks: Array<[string, string]> }>, lastEngineSeq: bigint): Checkpoint {
    const markets: Checkpoint['markets'] = {};
    for (const { market, bids, asks } of books) {
      markets[market] = { book: { bids, asks }, seq: 0, stats: { last: null, buckets: [] }, candles: [] };
    }
    return { lastEngineSeq: lastEngineSeq.toString(), markets };
  }

  static restore(checkpoint: Checkpoint, options: MarketDataOptions = {}): MarketData {
    const md = new MarketData(options);
    md.lastEngineSeq = BigInt(checkpoint.lastEngineSeq);
    for (const [symbol, saved] of Object.entries(checkpoint.markets)) {
      const state = md.market(symbol);
      state.book = DepthBook.fromJSON(saved.book);
      state.seq = saved.seq;
      state.stats = RollingStats.fromJSON(saved.stats);
      state.candles = CandleBuilder.fromJSON(symbol, saved.candles);
    }
    return md;
  }
}
