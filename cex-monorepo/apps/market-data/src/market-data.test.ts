import { describe, expect, it } from 'vitest';
import { CHAN, KEY, type DepthSnapshot, type DepthUpdateFrame, type Event, type KlineFrame, type TickerSnapshot } from '@cex/types';
import { Book } from '../../engine/src/book/index.js';
import { simulate } from '../../engine/src/test-utils/simulate.js';
import { SYMBOL } from '../../engine/src/test-utils/harness.js';
import { CandleBuilder } from './candles.js';
import { MarketData, type Publication } from './market-data.js';
import { RollingStats } from './stats.js';

const MINUTE = 60_000;
const BASE = 28_333_334 * MINUTE; // aligned to a minute
const DAY0 = Math.floor(1_700_000_000_000 / 86_400_000) * 86_400_000; // aligned to a UTC day

describe('RollingStats (hand-computed)', () => {
  const build = (): RollingStats => {
    const stats = new RollingStats();
    stats.add(100n, 2n, BASE);
    stats.add(110n, 1n, BASE + MINUTE + 5_000);
    stats.add(90n, 3n, BASE + 2 * MINUTE);
    stats.add(105n, 1n, BASE + 3 * MINUTE + 30_000);
    return stats;
  };

  it('reports open, high, low, last, volume and trade count', () => {
    expect(build().stats(BASE + 4 * MINUTE)).toEqual({ last: 105n, open: 100n, high: 110n, low: 90n, volume: 7n, trades: 4 });
  });

  it('keeps a minute until it is 1,440 minutes old, then drops exactly that minute', () => {
    const stats = build();
    // Last second of the window that still contains minute 0.
    expect(stats.stats(BASE + 1439 * MINUTE + 59_999).volume).toBe(7n);
    // One millisecond later minute 0 is out: open becomes the first trade of minute 1, volume loses 2.
    expect(stats.stats(BASE + 1440 * MINUTE)).toEqual({ last: 105n, open: 110n, high: 110n, low: 90n, volume: 5n, trades: 3 });
    expect(stats.stats(BASE + 1442 * MINUTE)).toEqual({ last: 105n, open: 105n, high: 105n, low: 105n, volume: 1n, trades: 1 });
  });

  it('keeps the last price once every trade has aged out', () => {
    expect(build().stats(BASE + 5000 * MINUTE)).toEqual({ last: 105n, open: 105n, high: 105n, low: 105n, volume: 0n, trades: 0 });
  });

  it('survives a checkpoint round trip', () => {
    const copy = RollingStats.fromJSON(JSON.parse(JSON.stringify(build().toJSON())) as ReturnType<RollingStats['toJSON']>);
    expect(copy.stats(BASE + 4 * MINUTE)).toEqual(build().stats(BASE + 4 * MINUTE));
  });
});

describe('CandleBuilder (hand-computed)', () => {
  it('builds 1m and 5m candles and closes the 1m candle when a trade lands in the next minute', () => {
    const builder = new CandleBuilder(SYMBOL);
    const at = (seconds: number): number => DAY0 + seconds * 1000;
    const first = [builder.add(100n, 1n, at(10)), builder.add(105n, 2n, at(20)), builder.add(95n, 1n, at(50))].flat();
    const oneMinute = first.filter((f) => f.i === '1m').at(-1)!;
    expect(oneMinute).toMatchObject({ t: DAY0, o: '100', h: '105', l: '95', c: '95', v: '4', x: false });

    const next = builder.add(102n, 1n, at(70));
    const closed = next.find((f) => f.i === '1m' && f.x)!;
    expect(closed).toMatchObject({ t: DAY0, o: '100', h: '105', l: '95', c: '95', v: '4', x: true });
    expect(next.find((f) => f.i === '1m' && !f.x)).toMatchObject({ t: DAY0 + MINUTE, o: '102', h: '102', l: '102', c: '102', v: '1' });
    expect(next.find((f) => f.i === '5m' && !f.x)).toMatchObject({ t: DAY0, o: '100', h: '105', l: '95', c: '102', v: '5' });
    expect(next.some((f) => f.i === '5m' && f.x)).toBe(false);
    expect(next.find((f) => f.i === '1d' && !f.x)).toMatchObject({ t: DAY0, v: '5' });
  });

  it('closes a candle whose time has passed even with no further trade', () => {
    const builder = new CandleBuilder(SYMBOL);
    builder.add(100n, 1n, DAY0 + 10_000);
    expect(builder.closeDue(DAY0 + 59_999)).toEqual([]);
    const closed = builder.closeDue(DAY0 + MINUTE);
    expect(closed.map((f) => f.i)).toEqual(['1m']);
    expect(closed[0]).toMatchObject({ x: true, o: '100', c: '100' });
    expect(builder.closeDue(DAY0 + MINUTE)).toEqual([]);
  });
});

const ev = (engineSeq: number, type: Event['type'], data: Record<string, unknown>, ts = BASE): Event =>
  ({ engineSeq: String(engineSeq), commandId: `c${engineSeq}`, type, ts, data });
const trade = (engineSeq: number, price: string, quantity: string, takerSide: 'BUY' | 'SELL', ts = BASE): Event =>
  ev(engineSeq, 'TRADE', { market: SYMBOL, price, quantity, quoteAmount: '0', makerOrderId: 'm', takerOrderId: 't', makerUserId: 'mu', takerUserId: 'tu', takerSide }, ts);

const frames = <T>(out: Publication[], channel: string): T[] =>
  out.flatMap((p) => (p.kind === 'publish' && p.channel === channel ? [JSON.parse(p.payload) as T] : []));
const stored = <T>(out: Publication[], key: string): T | undefined => {
  const hit = out.filter((p) => p.kind === 'set' && p.key === key).at(-1);
  return hit && hit.kind === 'set' ? (JSON.parse(hit.value) as T) : undefined;
};

describe('MarketData', () => {
  it('publishes trades with the maker side, a ticker and the ticker key', () => {
    const md = new MarketData();
    const out = [
      ...md.handle([trade(1, '100', '2', 'BUY'), trade(2, '110', '1', 'SELL')], BASE),
      ...md.tick(BASE),
    ];
    expect(frames(out, CHAN.trade(SYMBOL))).toEqual([
      { e: 'trade', s: SYMBOL, p: '100', q: '2', t: BASE, m: false },
      { e: 'trade', s: SYMBOL, p: '110', q: '1', t: BASE, m: true },
    ]);
    const ticker = stored<TickerSnapshot>(out, KEY.ticker(SYMBOL))!;
    expect(ticker).toEqual({ market: SYMBOL, last: '110', open24h: '100', high24h: '110', low24h: '100', volume24h: '3', ts: BASE });
    expect(frames<TickerSnapshot>(out, CHAN.ticker(SYMBOL))).toHaveLength(1);
    expect(frames<KlineFrame>(out, CHAN.kline('1m', SYMBOL))).toHaveLength(2);
  });

  it('republishes the ticker once a second and not before', () => {
    const md = new MarketData();
    md.handle([trade(1, '100', '1', 'BUY')], BASE);
    expect(md.tick(BASE)).not.toEqual([]);
    expect(md.tick(BASE + 500)).toEqual([]);
    expect(frames(md.tick(BASE + 1000), CHAN.ticker(SYMBOL))).toHaveLength(1);
  });

  it('ignores events it has already seen', () => {
    const md = new MarketData();
    md.handle([trade(1, '100', '2', 'BUY'), trade(2, '110', '1', 'BUY')], BASE);
    const again = md.handle([trade(1, '100', '2', 'BUY'), trade(2, '110', '1', 'BUY')], BASE);
    expect(again).toEqual([]);
    expect(stored<TickerSnapshot>(md.tick(BASE), KEY.ticker(SYMBOL))!.volume24h).toBe('3');
  });

  it('sends order and balance frames to the owner only, and nothing for the fee account', () => {
    const md = new MarketData();
    const out = md.handle([
      ev(1, 'ORDER_ACCEPTED', { orderId: 'o1', userId: 'u1', market: SYMBOL }),
      ev(2, 'ORDER_UPDATED', { orderId: 'o1', userId: 'u1', market: SYMBOL, status: 'PARTIALLY_FILLED', filledQuantity: '5' }),
      ev(3, 'ORDER_CANCELLED', { orderId: 'o1', userId: 'u1', market: SYMBOL, reason: 'USER', filledQuantity: '5' }),
      ev(4, 'ORDER_REJECTED', { orderId: 'o2', userId: 'u2', market: SYMBOL, rejectCode: 'INSUFFICIENT_FUNDS' }),
      ev(5, 'ORDER_REJECTED', { orderId: null, userId: null, market: null, rejectCode: 'ORDER_NOT_FOUND' }),
      ev(6, 'BALANCE_UPDATED', { userId: 'u1', asset: 'USDT', available: '7', locked: '3', entries: [] }),
      ev(7, 'BALANCE_UPDATED', { userId: 'system:fees', asset: 'USDT', available: '1', locked: '0', entries: [] }),
    ], BASE);
    expect(frames(out, CHAN.user('u1'))).toEqual([
      { e: 'orderUpdate', orderId: 'o1', market: SYMBOL, status: 'NEW', filledQuantity: '0' },
      { e: 'orderUpdate', orderId: 'o1', market: SYMBOL, status: 'PARTIALLY_FILLED', filledQuantity: '5' },
      { e: 'orderUpdate', orderId: 'o1', market: SYMBOL, status: 'CANCELLED', filledQuantity: '5', reason: 'USER' },
      { e: 'balanceUpdate', asset: 'USDT', available: '7', locked: '3' },
    ]);
    expect(frames(out, CHAN.user('u2'))).toEqual([
      { e: 'orderUpdate', orderId: 'o2', market: SYMBOL, status: 'REJECTED', filledQuantity: '0', reason: 'INSUFFICIENT_FUNDS' },
    ]);
    expect(out).toHaveLength(5);
  });

  it('batches depth changes into 100 ms windows, keeping the newest total per level', () => {
    const md = new MarketData();
    const delta = (n: number, side: string, price: string, quantity: string): Event => ev(n, 'DEPTH_DELTA', { market: SYMBOL, side, price, quantity });
    md.handle([delta(1, 'BUY', '100', '5'), delta(2, 'SELL', '101', '4'), delta(3, 'BUY', '100', '7'), delta(4, 'BUY', '99', '1')], BASE);
    expect(md.tick(BASE + 99)).toEqual([]);
    const out = md.tick(BASE + 100);
    expect(frames<DepthUpdateFrame>(out, CHAN.depth(SYMBOL))).toEqual([
      { e: 'depthUpdate', seq: 1, s: SYMBOL, b: [['100', '7'], ['99', '1']], a: [['101', '4']] },
    ]);
    expect(stored<DepthSnapshot>(out, KEY.depth(SYMBOL))).toEqual({
      market: SYMBOL, seq: 1, bids: [['100', '7'], ['99', '1']], asks: [['101', '4']],
    });
    // A removal travels as quantity 0 and the next frame is seq 2.
    md.handle([delta(5, 'BUY', '100', '0')], BASE + 500);
    const next = md.tick(BASE + 600);
    expect(frames<DepthUpdateFrame>(next, CHAN.depth(SYMBOL))).toEqual([{ e: 'depthUpdate', seq: 2, s: SYMBOL, b: [['100', '0']], a: [] }]);
    expect(stored<DepthSnapshot>(next, KEY.depth(SYMBOL))!.bids).toEqual([['99', '1']]);
  });

  it('continues exactly as before after a checkpoint and restore', () => {
    const { events } = simulate(21, 1500);
    const run = (md: MarketData, list: Event[], start: number): Publication[] => {
      const out: Publication[] = [];
      list.forEach((event, i) => out.push(...md.handle([event], start + i * 40), ...md.tick(start + i * 40 + 20)));
      return out;
    };
    const half = Math.floor(events.length / 2);
    const original = new MarketData();
    run(original, events.slice(0, half), BASE);
    original.tick(BASE + 1e7); // close any open window so the checkpoint is allowed
    const restored = MarketData.restore(JSON.parse(JSON.stringify(original.checkpoint())) as ReturnType<MarketData['checkpoint']>);
    const a = run(original, events.slice(half), BASE + 2e7);
    const b = run(restored, events.slice(half), BASE + 2e7);
    expect(b).toEqual(a);
  });

  it('refuses to checkpoint while a depth window is open', () => {
    const md = new MarketData();
    md.handle([ev(1, 'DEPTH_DELTA', { market: SYMBOL, side: 'BUY', price: '1', quantity: '1' })], BASE);
    expect(() => md.checkpoint()).toThrow();
  });
});

describe('depth against the real engine', () => {
  const { events, state } = simulate(3, 14000);
  const deltas = events.filter((e) => e.type === 'DEPTH_DELTA').length;
  const engineBook = (book: Book): { bids: [string, string][]; asks: [string, string][] } => {
    const depth = book.depth(1_000_000);
    const text = (levels: [bigint, bigint][]): [string, string][] => levels.map(([p, q]) => [p.toString(), q.toString()]);
    return { bids: text(depth.bids), asks: text(depth.asks) };
  };
  const apply = (levels: Map<string, string>, changes: [string, string][]): void => {
    for (const [price, quantity] of changes) {
      if (quantity === '0') levels.delete(price);
      else levels.set(price, quantity);
    }
  };
  const sorted = (levels: Map<string, string>, descending: boolean): [string, string][] =>
    [...levels].sort(([a], [b]) => (BigInt(a) < BigInt(b) ? -1 : 1) * (descending ? -1 : 1));

  it('has enough depth events for the property to mean something', () => {
    expect(deltas).toBeGreaterThanOrEqual(10_000);
  });

  it('keeps seq gap-free and in order, and every snapshot equals the book rebuilt from frames', () => {
    const md = new MarketData({ depthLevels: 1_000_000 });
    const bids = new Map<string, string>();
    const asks = new Map<string, string>();
    let seq = 0;
    let snapshot: DepthSnapshot | undefined;
    let lateSnapshot: DepthSnapshot | undefined;
    const lateFrames: DepthUpdateFrame[] = [];
    let now = BASE;
    let index = 0;
    let size = 1;
    const consume = (out: Publication[]): void => {
      for (const item of out) {
        if (item.kind === 'set' && item.key === KEY.depth(SYMBOL)) snapshot = JSON.parse(item.value) as DepthSnapshot;
        if (item.kind !== 'publish' || item.channel !== CHAN.depth(SYMBOL)) continue;
        const frame = JSON.parse(item.payload) as DepthUpdateFrame;
        expect(frame.seq).toBe(seq + 1);
        seq = frame.seq;
        apply(bids, frame.b);
        apply(asks, frame.a);
        expect(snapshot!.seq).toBe(seq);
        expect(snapshot!.bids).toEqual(sorted(bids, true));
        expect(snapshot!.asks).toEqual(sorted(asks, false));
        if (seq === 200) lateSnapshot = snapshot;
        if (seq > 200) lateFrames.push(frame);
      }
    };
    while (index < events.length) {
      size = 1 + ((size * 7 + 3) % 40); // varied batch sizes
      now += 30;
      consume(md.handle(events.slice(index, index + size), now));
      consume(md.tick(now));
      index += size;
    }
    consume(md.tick(now + 1000));
    expect(seq).toBeGreaterThan(300);

    const expected = engineBook(state.markets.get(SYMBOL)!.book);
    expect(sorted(bids, true)).toEqual(expected.bids);
    expect(sorted(asks, false)).toEqual(expected.asks);

    // A client that joins at seq 200 with that snapshot and applies only later frames ends in the same place.
    const lateBids = new Map(lateSnapshot!.bids);
    const lateAsks = new Map(lateSnapshot!.asks);
    for (const frame of lateFrames) {
      apply(lateBids, frame.b);
      apply(lateAsks, frame.a);
    }
    expect(sorted(lateBids, true)).toEqual(expected.bids);
    expect(sorted(lateAsks, false)).toEqual(expected.asks);
  }, 120_000);
});

describe('seeding market data from the engine\'s books (after a restore)', () => {
  it('gives depth that equals the engine\'s own books, and carries on from the restore point', () => {
    const { state, events } = simulate(41, 6000);
    const books = [...state.markets].map(([market, m]) => {
      const depth = m.book.depth(1_000_000);
      const text = (levels: Array<[bigint, bigint]>): Array<[string, string]> => levels.map(([p, q]) => [p.toString(), q.toString()]);
      return { market, bids: text(depth.bids), asks: text(depth.asks) };
    });
    expect(books[0]!.bids.length + books[0]!.asks.length).toBeGreaterThan(5);

    const md = MarketData.restore(MarketData.checkpointFromBooks(books, state.seq), { depthLevels: 1_000_000 });
    expect(md.lastSeq).toBe(state.seq);
    const [bookOut] = md.tick(BASE + 1e9); // nothing pending: no frame yet
    expect(bookOut).toBeUndefined();

    // A change after the restore point is applied on top of the seeded book, and events from before it are ignored.
    const market = books[0]!.market;
    const bestBid = books[0]!.bids[0]!;
    const next = Number(state.seq) + 1;
    const stale = events.find((e) => e.type === 'DEPTH_DELTA')!; // an old event, from before the restore point
    expect(md.handle([stale], BASE)).toEqual([]);
    md.handle([ev(next, 'DEPTH_DELTA', { market, side: 'BUY', price: bestBid[0], quantity: '0' })], BASE);
    const out = md.tick(BASE + 1000);
    const snapshot = stored<DepthSnapshot>(out, KEY.depth(market))!;
    expect(snapshot.bids[0]).toEqual(books[0]!.bids[1]); // the best bid was removed; the next one is now first
    expect(snapshot.bids).toHaveLength(books[0]!.bids.length - 1);
    expect(snapshot.asks).toEqual(books[0]!.asks);
  });

  it('starts everything else empty rather than inventing it', () => {
    const md = MarketData.restore(MarketData.checkpointFromBooks([{ market: SYMBOL, bids: [['100', '5']], asks: [['101', '4']] }], 77n));
    expect(md.tick(BASE + 10_000_000)).toEqual([]); // no ticker without a trade
    expect(md.checkpoint().markets[SYMBOL]!.stats).toEqual({ last: null, buckets: [] });
    expect(md.checkpoint().markets[SYMBOL]!.candles).toEqual([]);
    expect(md.checkpoint().lastEngineSeq).toBe('77');
  });
});
