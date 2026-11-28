import { describe, expect, it } from 'vitest';
import type { Command } from '@cex/types';
import { remainingQuantity } from '../book/index.js';
import { amt, Harness, ofType, SYMBOL, types } from '../test-utils/harness.js';
import { checkBook, processCommand, StubBalanceManager, type BalanceManager } from './index.js';

describe('matching', () => {
  it('fully fills a resting order at the maker price', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '10');
    const events = h.limit('bob', 'b1', 'BUY', '100', '10');
    expect(types(events)).toEqual(['ORDER_ACCEPTED', 'TRADE', 'ORDER_UPDATED', 'ORDER_UPDATED', 'DEPTH_DELTA']);
    expect(events[1]!.data).toMatchObject({
      price: amt('100'), quantity: amt('10'), quoteAmount: amt('1000'),
      makerOrderId: 'a1', takerOrderId: 'b1', makerUserId: 'alice', takerUserId: 'bob', takerSide: 'BUY',
    });
    expect(events[2]!.data).toMatchObject({ orderId: 'a1', status: 'FILLED' });
    expect(events[3]!.data).toMatchObject({ orderId: 'b1', status: 'FILLED' });
    expect(events[4]!.data).toEqual({ market: SYMBOL, side: 'SELL', price: amt('100'), quantity: '0' });
    expect(h.book().size).toBe(0);
  });

  it('partially fills a resting maker and fully fills the taker', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '10');
    const events = h.limit('bob', 'b1', 'BUY', '100', '4');
    expect(ofType(events, 'TRADE')[0]!.data).toMatchObject({ quantity: amt('4') });
    expect(events[2]!.data).toMatchObject({ orderId: 'a1', status: 'PARTIALLY_FILLED', remainingQuantity: amt('6') });
    expect(events.at(-1)!.data).toMatchObject({ side: 'SELL', quantity: amt('6') });
    expect(remainingQuantity(h.book().get('a1')!)).toBe(6n * 10n ** 8n);
  });

  it('rests the remainder of a partially filled taker', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '4');
    const events = h.limit('bob', 'b1', 'BUY', '100', '10');
    expect(types(events)).toEqual(['ORDER_ACCEPTED', 'TRADE', 'ORDER_UPDATED', 'ORDER_PLACED', 'DEPTH_DELTA', 'DEPTH_DELTA']);
    expect(ofType(events, 'ORDER_PLACED')[0]!.data).toMatchObject({ status: 'PARTIALLY_FILLED', filledQuantity: amt('4'), remainingQuantity: amt('6') });
    expect(h.book().bestBid()).toMatchObject({ orderId: 'b1', filled: 4n * 10n ** 8n });
    expect(h.book().bids.best()!.totalQuantity).toBe(6n * 10n ** 8n);
    expect(h.book().bestAsk()).toBeUndefined();
  });

  it('sweeps several price levels, best price first', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '2');
    h.limit('alice', 'a2', 'SELL', '101', '3');
    h.limit('alice', 'a3', 'SELL', '102', '5');
    const events = h.limit('bob', 'b1', 'BUY', '102', '8');
    const trades = ofType(events, 'TRADE').map((e) => [e.data.price, e.data.quantity]);
    expect(trades).toEqual([[amt('100'), amt('2')], [amt('101'), amt('3')], [amt('102'), amt('3')]]);
    expect(ofType(events, 'DEPTH_DELTA').map((e) => e.data.quantity)).toEqual(['0', '0', amt('2')]);
    expect(h.book().asks.size).toBe(1);
    expect(h.book().bestAsk()!.orderId).toBe('a3');
  });

  it('matches in time priority at equal price', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '1');
    h.limit('carol', 'c1', 'SELL', '100', '1');
    const events = h.limit('bob', 'b1', 'BUY', '100', '1');
    expect(ofType(events, 'TRADE')[0]!.data.makerOrderId).toBe('a1');
    expect(h.book().bestAsk()!.orderId).toBe('c1');
  });

  it('executes at the maker price for both taker sides', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '1');
    expect(ofType(h.limit('bob', 'b1', 'BUY', '110', '1'), 'TRADE')[0]!.data.price).toBe(amt('100'));
    h.limit('alice', 'a2', 'BUY', '100', '1');
    expect(ofType(h.limit('bob', 'b2', 'SELL', '90', '1'), 'TRADE')[0]!.data.price).toBe(amt('100'));
  });

  it('does not match a limit order that does not cross', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '101', '1');
    const events = h.limit('bob', 'b1', 'BUY', '100', '1');
    expect(types(events)).toEqual(['ORDER_ACCEPTED', 'ORDER_PLACED', 'DEPTH_DELTA']);
    expect(ofType(events, 'ORDER_PLACED')[0]!.data).toMatchObject({ status: 'OPEN' });
  });

  it('lets a market buy spend its budget and stops mid-level', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '3');
    h.limit('alice', 'a2', 'SELL', '110', '5');
    const events = h.marketBuy('bob', 'b1', '400');
    const trades = ofType(events, 'TRADE');
    expect(trades.map((e) => [e.data.price, e.data.quantity, e.data.quoteAmount])).toEqual([
      [amt('100'), amt('3'), amt('300')],
      [amt('110'), amt('0.909'), amt('99.99')],
    ]);
    expect(ofType(events, 'ORDER_UPDATED').at(-1)!.data).toMatchObject({ orderId: 'b1', status: 'FILLED' });
    expect(remainingQuantity(h.book().get('a2')!)).toBe(4091n * 10n ** 5n);
  });

  it('treats a market buy that spends its budget exactly as filled', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '3');
    const events = h.marketBuy('bob', 'b1', '300');
    expect(types(events)).toEqual(['ORDER_ACCEPTED', 'TRADE', 'ORDER_UPDATED', 'ORDER_UPDATED', 'DEPTH_DELTA']);
    expect(events[3]!.data).toMatchObject({ orderId: 'b1', status: 'FILLED' });
  });

  it('cancels the unspent part of a market buy when the book runs out', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '1');
    const events = h.marketBuy('bob', 'b1', '500');
    expect(ofType(events, 'ORDER_CANCELLED')[0]!.data).toMatchObject({
      reason: 'MARKET_REMAINDER', filledQuantity: amt('1'), remainingQuoteQuantity: amt('400'),
    });
  });

  it('cancels a market buy on an empty book', () => {
    const h = new Harness();
    const events = h.marketBuy('bob', 'b1', '100');
    expect(types(events)).toEqual(['ORDER_ACCEPTED', 'ORDER_CANCELLED']);
    expect(events[1]!.data).toMatchObject({ reason: 'MARKET_REMAINDER', filledQuantity: '0' });
  });

  it('fills what a thin book allows for a market sell and cancels the rest', () => {
    const h = new Harness();
    h.limit('bob', 'b1', 'BUY', '100', '2');
    const events = h.marketSell('alice', 'a1', '5');
    expect(types(events)).toEqual(['ORDER_ACCEPTED', 'TRADE', 'ORDER_UPDATED', 'ORDER_CANCELLED', 'DEPTH_DELTA']);
    expect(ofType(events, 'ORDER_CANCELLED')[0]!.data).toMatchObject({
      reason: 'MARKET_REMAINDER', filledQuantity: amt('2'), remainingQuantity: amt('3'),
    });
    expect(h.book().size).toBe(0);
  });

  it('fully fills a market sell that the book can absorb', () => {
    const h = new Harness();
    h.limit('bob', 'b1', 'BUY', '100', '5');
    const events = h.marketSell('alice', 'a1', '2');
    expect(ofType(events, 'ORDER_UPDATED').at(-1)!.data).toMatchObject({ orderId: 'a1', status: 'FILLED' });
  });

  it('cancels the remainder of an IOC order', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '2');
    const events = h.limit('bob', 'b1', 'BUY', '100', '5', { ioc: true });
    expect(ofType(events, 'ORDER_CANCELLED')[0]!.data).toMatchObject({ reason: 'IOC', filledQuantity: amt('2'), remainingQuantity: amt('3') });
    expect(h.book().bestBid()).toBeUndefined();
    const none = h.limit('bob', 'b2', 'BUY', '90', '1', { ioc: true });
    expect(types(none)).toEqual(['ORDER_ACCEPTED', 'ORDER_CANCELLED']);
  });

  it('rejects a post-only order that would cross and accepts one that would not', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '1');
    const crossing = h.limit('bob', 'b1', 'BUY', '100', '1', { postOnly: true });
    expect(types(crossing)).toEqual(['ORDER_REJECTED']);
    expect(crossing[0]!.data).toMatchObject({ rejectCode: 'POST_ONLY_WOULD_CROSS', orderId: 'b1' });
    expect(h.book().size).toBe(1);
    const resting = h.limit('bob', 'b2', 'BUY', '99', '1', { postOnly: true });
    expect(types(resting)).toEqual(['ORDER_ACCEPTED', 'ORDER_PLACED', 'DEPTH_DELTA']);
    expect(types(h.limit('carol', 'c1', 'SELL', '99', '1', { postOnly: true }))).toEqual(['ORDER_REJECTED']);
  });

  it('cancels the taker on a self trade and leaves the maker resting', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '1');
    const events = h.limit('alice', 'a2', 'BUY', '100', '1');
    expect(types(events)).toEqual(['ORDER_ACCEPTED', 'ORDER_CANCELLED']);
    expect(events[1]!.data).toMatchObject({ reason: 'SELF_TRADE', filledQuantity: '0' });
    expect(h.book().get('a1')).toBeDefined();
    expect(h.book().get('a2')).toBeUndefined();
  });

  it('keeps trades made before a self trade is reached', () => {
    const h = new Harness();
    h.limit('bob', 'b1', 'SELL', '99', '1');
    h.limit('alice', 'a1', 'SELL', '100', '1');
    const events = h.limit('alice', 'a2', 'BUY', '100', '5');
    expect(types(events)).toEqual(['ORDER_ACCEPTED', 'TRADE', 'ORDER_UPDATED', 'ORDER_CANCELLED', 'DEPTH_DELTA']);
    expect(events[3]!.data).toMatchObject({ reason: 'SELF_TRADE', filledQuantity: amt('1') });
    expect(h.book().bestAsk()!.orderId).toBe('a1');
  });
});

describe('cancel, halt and resume', () => {
  it('cancels a resting order and reports the new level total', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'BUY', '100', '2');
    h.limit('carol', 'c1', 'BUY', '100', '3');
    const events = h.cancel('alice', 'a1');
    expect(types(events)).toEqual(['ORDER_CANCELLED', 'DEPTH_DELTA']);
    expect(events[0]!.data).toMatchObject({ orderId: 'a1', reason: 'USER', filledQuantity: '0', remainingQuantity: amt('2') });
    expect(events[1]!.data).toMatchObject({ side: 'BUY', price: amt('100'), quantity: amt('3') });
  });

  it('keeps the filled part when a partially filled order is cancelled', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '5');
    h.limit('bob', 'b1', 'BUY', '100', '2');
    const events = h.cancel('alice', 'a1');
    expect(events[0]!.data).toMatchObject({ filledQuantity: amt('2'), remainingQuantity: amt('3') });
    expect(events[1]!.data).toMatchObject({ quantity: '0' });
  });

  it('rejects cancels of unknown orders, unknown markets and other users orders', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'BUY', '100', '1');
    expect(h.cancel('alice', 'missing')[0]!.data).toMatchObject({ rejectCode: 'ORDER_NOT_FOUND' });
    expect(h.cancel('alice', 'a1', 'NOPE')[0]!.data).toMatchObject({ rejectCode: 'ORDER_NOT_FOUND' });
    expect(h.cancel('mallory', 'a1')[0]!.data).toMatchObject({ rejectCode: 'NOT_OWNER' });
    expect(h.book().get('a1')).toBeDefined();
    h.cancel('alice', 'a1');
    expect(h.cancel('alice', 'a1')[0]!.data).toMatchObject({ rejectCode: 'ORDER_NOT_FOUND' });
  });

  it('rejects placing on a halted market but still accepts cancels', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'BUY', '100', '1');
    expect(h.halt()[0]).toMatchObject({ type: 'MARKET_STATUS', data: { market: SYMBOL, status: 'HALTED' } });
    const rejected = h.limit('bob', 'b1', 'SELL', '100', '1');
    expect(types(rejected)).toEqual(['ORDER_REJECTED']);
    expect(rejected[0]!.data).toMatchObject({ rejectCode: 'MARKET_NOT_ACTIVE' });
    expect(types(h.cancel('alice', 'a1'))).toEqual(['ORDER_CANCELLED', 'DEPTH_DELTA']);
    h.resume();
    expect(types(h.limit('bob', 'b2', 'SELL', '100', '1'))).toEqual(['ORDER_ACCEPTED', 'ORDER_PLACED', 'DEPTH_DELTA']);
  });

  it('produces no events for an unknown market or an unsupported command', () => {
    const h = new Harness();
    expect(h.send('HALT_MARKET', { market: 'NOPE' })).toEqual([]);
    const before = h.state.seq;
    expect(h.send('DEPOSIT', { asset: 'USDT', amount: amt('5') }, 'alice')).toEqual([]);
    expect(h.state.seq).toBe(before);
  });
});

describe('market configuration', () => {
  it('creates a market and updates its settings without touching the book', () => {
    const h = new Harness(undefined, false);
    const created = h.configure();
    expect(created[0]).toMatchObject({ type: 'MARKET_STATUS', data: { market: SYMBOL, status: 'ACTIVE', tickSize: amt('0.01') } });
    h.limit('alice', 'a1', 'BUY', '100', '1');
    const updated = h.configure({ tickSize: amt('0.05'), takerFeeBps: '12' });
    expect(updated[0]!.data).toMatchObject({ tickSize: amt('0.05'), takerFeeBps: 12 });
    expect(h.book().get('a1')).toBeDefined();
    expect(h.limit('alice', 'a2', 'BUY', '100.01', '1')[0]!.data).toMatchObject({ rejectCode: 'INVALID_TICK' });
  });

  it('ignores an invalid configuration', () => {
    const h = new Harness(undefined, false);
    expect(h.configure({ tickSize: '0' })).toEqual([]);
    expect(h.configure({ status: 'SLEEPING' })).toEqual([]);
    expect(h.state.markets.size).toBe(0);
  });
});

describe('validation', () => {
  const cases: Array<[string, Record<string, string | boolean>, string]> = [
    ['unknown market', { market: 'NOPE', side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1') }, 'MARKET_NOT_ACTIVE'],
    ['price off the tick', { side: 'BUY', type: 'LIMIT', price: amt('100.005'), quantity: amt('1') }, 'INVALID_TICK'],
    ['quantity off the lot', { side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1.0005') }, 'INVALID_LOT'],
    ['below min notional', { side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('0.005') }, 'BELOW_MIN_NOTIONAL'],
    ['market buy below min notional', { side: 'BUY', type: 'MARKET', quoteQuantity: amt('0.5') }, 'BELOW_MIN_NOTIONAL'],
    ['market sell off the lot', { side: 'SELL', type: 'MARKET', quantity: amt('1.0005') }, 'INVALID_LOT'],
    ['post-only with ioc', { side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1'), postOnly: true, ioc: true }, 'INVALID_FLAGS'],
    ['post-only market', { side: 'BUY', type: 'MARKET', quoteQuantity: amt('10'), postOnly: true }, 'INVALID_FLAGS'],
    ['market with price', { side: 'SELL', type: 'MARKET', quantity: amt('1'), price: amt('100') }, 'INVALID_FLAGS'],
    ['market buy without quote quantity', { side: 'BUY', type: 'MARKET' }, 'INVALID_FLAGS'],
    ['market buy with quantity', { side: 'BUY', type: 'MARKET', quoteQuantity: amt('10'), quantity: amt('1') }, 'INVALID_FLAGS'],
    ['market sell with quote quantity', { side: 'SELL', type: 'MARKET', quantity: amt('1'), quoteQuantity: amt('10') }, 'INVALID_FLAGS'],
    ['market sell without quantity', { side: 'SELL', type: 'MARKET' }, 'INVALID_FLAGS'],
    ['limit with quote quantity', { side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1'), quoteQuantity: amt('100') }, 'INVALID_FLAGS'],
    ['limit without price', { side: 'BUY', type: 'LIMIT', quantity: amt('1') }, 'INVALID_FLAGS'],
    ['limit with zero quantity', { side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: '0' }, 'INVALID_FLAGS'],
    ['malformed price', { side: 'BUY', type: 'LIMIT', price: 'abc', quantity: amt('1') }, 'INVALID_FLAGS'],
    ['negative price', { side: 'BUY', type: 'LIMIT', price: '-5', quantity: amt('1') }, 'INVALID_FLAGS'],
    ['unknown side', { side: 'UP', type: 'LIMIT', price: amt('100'), quantity: amt('1') }, 'INVALID_FLAGS'],
    ['unknown type', { side: 'BUY', type: 'STOP', price: amt('100'), quantity: amt('1') }, 'INVALID_FLAGS'],
    ['non-boolean flag', { side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1'), ioc: 'yes' }, 'INVALID_FLAGS'],
    ['overlong client order id', { side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1'), clientOrderId: 'x'.repeat(37) }, 'INVALID_FLAGS'],
  ];

  it.each(cases)('rejects: %s', (_name, fields, code) => {
    const h = new Harness();
    const events = h.send('PLACE_ORDER', { orderId: 'o1', market: SYMBOL, ...fields }, 'alice');
    expect(types(events)).toEqual(['ORDER_REJECTED']);
    expect(events[0]!.data).toMatchObject({ rejectCode: code });
    expect(h.book().size).toBe(0);
  });

  it('rejects an order without a user', () => {
    const h = new Harness();
    const events = h.send('PLACE_ORDER', { orderId: 'o1', market: SYMBOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1') });
    expect(events[0]!.data).toMatchObject({ rejectCode: 'INVALID_FLAGS' });
  });

  it('rejects an order id that is already resting', () => {
    const h = new Harness();
    h.limit('alice', 'o1', 'BUY', '100', '1');
    const events = h.limit('alice', 'o1', 'BUY', '99', '1');
    expect(events[0]!.data).toMatchObject({ rejectCode: 'DUPLICATE_ORDER' });
    expect(h.book().size).toBe(1);
  });
});

describe('idempotency and sequencing', () => {
  it('returns the original events for a repeated commandId and changes nothing', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '1');
    const first = h.limit('bob', 'b1', 'BUY', '100', '1', { commandId: 'dup' });
    const seq = h.state.seq;
    const snapshot = JSON.stringify(h.book().snapshot());
    const second = h.limit('bob', 'b1', 'BUY', '100', '1', { commandId: 'dup' });
    expect(h.lastReplayed).toBe(true);
    expect(second).toEqual(first);
    expect(h.state.seq).toBe(seq);
    expect(JSON.stringify(h.book().snapshot())).toBe(snapshot);
  });

  it('returns the original result for a repeated clientOrderId under a new commandId', () => {
    const h = new Harness();
    const first = h.limit('alice', 'a1', 'BUY', '100', '1', { clientOrderId: 'mine' });
    const second = h.limit('alice', 'a2', 'BUY', '100', '1', { clientOrderId: 'mine' });
    expect(h.lastReplayed).toBe(true);
    expect(second).toEqual(first);
    expect(h.book().get('a2')).toBeUndefined();
    h.limit('carol', 'c1', 'BUY', '100', '1', { clientOrderId: 'mine' });
    expect(h.lastReplayed).toBe(false);
    expect(h.book().get('c1')).toBeDefined();
  });

  it('replays a rejected command with the same rejection', () => {
    const h = new Harness();
    const first = h.limit('alice', 'a1', 'BUY', '100.005', '1', { commandId: 'bad' });
    const second = h.limit('alice', 'a1', 'BUY', '100.005', '1', { commandId: 'bad' });
    expect(second).toEqual(first);
    expect(h.lastReplayed).toBe(true);
  });

  it('numbers events consecutively from the supplied sequence and carries the command id and time', () => {
    const h = new Harness();
    h.now = 42;
    h.limit('alice', 'a1', 'SELL', '100', '1');
    const events = h.limit('bob', 'b1', 'BUY', '100', '1', { commandId: 'xyz' });
    const seqs = events.map((e) => BigInt(e.engineSeq));
    expect(seqs).toEqual(seqs.map((_, i) => seqs[0]! + BigInt(i)));
    expect(seqs[0]!).toBeGreaterThan(1n);
    expect(h.state.seq).toBe(seqs.at(-1));
    expect(events.every((e) => e.commandId === 'xyz' && e.ts === 42)).toBe(true);
  });

  it('gives a resting order the sequence number of its acceptance for time priority', () => {
    const h = new Harness();
    const events = h.limit('alice', 'a1', 'BUY', '100', '1');
    expect(h.book().get('a1')!.engineSeq).toBe(BigInt(events[0]!.engineSeq));
  });

  it('refuses a sequence number that is not after the last one', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'BUY', '100', '1');
    const command = h.command('CANCEL_ORDER', { orderId: 'a1', market: SYMBOL }, 'alice');
    expect(() => processCommand(h.state, command, { engineSeq: h.state.seq, now: 0 })).toThrow(/engineSeq/);
  });
});

describe('balance manager hooks', () => {
  it('locks the right asset and amount for each order shape and releases on cancel', () => {
    const balances = new StubBalanceManager(true);
    const h = new Harness({ balances });
    h.limit('bob', 'b1', 'BUY', '100', '1');
    h.limit('alice', 'a1', 'SELL', '120', '2');
    h.marketBuy('carol', 'c1', '50');
    h.marketSell('dave', 'd1', '1');
    h.cancel('alice', 'a1');
    const locks = balances.calls.flatMap((c) => (c.kind === 'lock' ? [[c.request.orderId, c.request.asset, c.request.amount.toString()]] : []));
    expect(locks).toEqual([
      ['b1', 'USDT', amt('100')], ['a1', 'SOL', amt('2')], ['c1', 'USDT', amt('50')], ['d1', 'SOL', amt('1')],
    ]);
    expect(balances.calls.some((c) => c.kind === 'release' && c.orderId === 'a1')).toBe(true);
  });

  it('rounds a limit buy lock up', () => {
    const balances = new StubBalanceManager(true);
    const h = new Harness({ balances }, false);
    h.configure({ tickSize: '1', lotSize: '1', minNotional: '0' });
    h.limit('bob', 'b1', 'BUY', '0.00000003', '0.00000001');
    expect(balances.calls[0]).toMatchObject({ kind: 'lock', request: { asset: 'USDT', amount: 1n } });
  });

  it('reports each trade for settlement', () => {
    const balances = new StubBalanceManager(true);
    const h = new Harness({ balances });
    h.limit('alice', 'a1', 'SELL', '100', '1');
    h.limit('bob', 'b1', 'BUY', '100', '1');
    const settle = balances.calls.find((c) => c.kind === 'settle');
    expect(settle).toMatchObject({ trade: { makerOrderId: 'a1', takerOrderId: 'b1', takerSide: 'BUY' } });
  });

  it('rejects with INSUFFICIENT_FUNDS when the balance manager refuses the lock', () => {
    // Only the lock matters here; the rest of the interface is never reached because the order is rejected first.
    const refusing = { lockForOrder: () => false, releaseLock: () => undefined, settleTrade: () => undefined } as unknown as BalanceManager;
    const h = new Harness({ balances: refusing });
    const events = h.limit('alice', 'a1', 'BUY', '100', '1');
    expect(types(events)).toEqual(['ORDER_REJECTED']);
    expect(events[0]!.data).toMatchObject({ rejectCode: 'INSUFFICIENT_FUNDS' });
    expect(h.book().size).toBe(0);
  });

  it('releases the lock when a post-only, IOC, self-trade or market remainder is cancelled', () => {
    const balances = new StubBalanceManager(true);
    const h = new Harness({ balances });
    h.limit('alice', 'a1', 'SELL', '100', '1');
    h.limit('bob', 'p1', 'BUY', '100', '1', { postOnly: true });
    h.limit('bob', 'i1', 'BUY', '90', '1', { ioc: true });
    h.limit('alice', 's1', 'BUY', '100', '1');
    h.marketSell('bob', 'm1', '1');
    const released = balances.calls.flatMap((c) => (c.kind === 'release' ? [c.orderId] : []));
    expect(released).toEqual(['p1', 'i1', 's1', 'm1']);
  });
});

describe('debug assertions', () => {
  it('passes through normal flows with assertions on', () => {
    const h = new Harness({ assertInvariants: true });
    h.limit('alice', 'a1', 'SELL', '100', '3');
    h.limit('bob', 'b1', 'BUY', '100', '1');
    h.cancel('alice', 'a1');
    expect(h.book().size).toBe(0);
  });

  it('detects a crossed book', () => {
    const h = new Harness({ assertInvariants: true });
    h.limit('alice', 'a1', 'SELL', '100', '1');
    h.book().add({
      orderId: 'rogue', userId: 'x', market: SYMBOL, side: 'BUY' as never, type: 'LIMIT', price: 101n * 10n ** 8n,
      quantity: 1n, filled: 0n, engineSeq: 99n, postOnly: false, ioc: false, lockedAmount: 0n,
    });
    expect(() => h.limit('carol', 'c1', 'BUY', '50', '1')).toThrow(/crossed book/);
    expect(() => checkBook(h.book(), SYMBOL)).toThrow(/crossed/);
  });

  it('detects a wrong level total', () => {
    const h = new Harness();
    h.limit('alice', 'a1', 'SELL', '100', '2');
    h.book().asks.best()!.totalQuantity = 1n;
    expect(() => checkBook(h.book(), SYMBOL)).toThrow(/total/);
  });
});

describe('command shape', () => {
  it('accepts a hand-built command object', () => {
    const h = new Harness();
    const command: Command = {
      commandId: 'raw-1', type: 'PLACE_ORDER', userId: 'alice', ts: 1,
      payload: { orderId: 'o1', market: SYMBOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1') },
    };
    expect(types(h.run(command))).toEqual(['ORDER_ACCEPTED', 'ORDER_PLACED', 'DEPTH_DELTA']);
  });
});
