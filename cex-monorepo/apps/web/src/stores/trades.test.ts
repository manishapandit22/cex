import { describe, expect, it } from 'vitest';
import type { PublicTradeDto, TradeFrame } from '@cex/types';
import { MAX_TRADES, addTrade, frameToTrade, useTrades } from './trades';

const trade = (n: number, side: 'BUY' | 'SELL' = 'BUY'): PublicTradeDto => ({ tradeId: String(n), price: String(100 + n), quantity: '1', side, time: 1_000 + n });
const frame = (over: Partial<TradeFrame> = {}): TradeFrame => ({ e: 'trade', s: 'SOL_USDT', p: '100', q: '5', t: 5_000, m: false, ...over });

describe('addTrade', () => {
  it('puts the newest first and keeps only the last 50', () => {
    let list: PublicTradeDto[] = [];
    for (let i = 1; i <= 60; i += 1) list = addTrade(list, trade(i));
    expect(list).toHaveLength(MAX_TRADES);
    expect(list[0]!.tradeId).toBe('60');
    expect(list.at(-1)!.tradeId).toBe('11');
  });

  it('does not add the same trade twice, by id or by its numbers', () => {
    const first = addTrade([], trade(1));
    expect(addTrade(first, trade(1))).toBe(first);
    expect(addTrade(first, { ...trade(1), tradeId: 'other-name' })).toBe(first); // history and stream name one trade differently
    expect(addTrade(first, { ...trade(1), tradeId: 'x', quantity: '2' })).toHaveLength(2);
  });
});

describe('frameToTrade', () => {
  it('colours by the taker side: m (buyer was maker) means the taker sold', () => {
    expect(frameToTrade(frame({ m: false })).side).toBe('BUY');
    expect(frameToTrade(frame({ m: true })).side).toBe('SELL');
    expect(frameToTrade(frame())).toMatchObject({ price: '100', quantity: '5', time: 5_000 });
  });
});

describe('useTrades', () => {
  it('starts from history, takes live frames on top, and resets', () => {
    useTrades.getState().setHistory([trade(2), trade(1)]);
    expect(useTrades.getState().status).toBe('ready');
    useTrades.getState().push(frame({ t: 9_000 }));
    expect(useTrades.getState().trades).toHaveLength(3);
    expect(useTrades.getState().trades[0]!.time).toBe(9_000);
    useTrades.getState().reset();
    expect(useTrades.getState().trades).toEqual([]);
    expect(useTrades.getState().status).toBe('idle');
  });
});
