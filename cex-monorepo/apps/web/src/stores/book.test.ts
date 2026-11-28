import { describe, expect, it } from 'vitest';
import { applySnapshot, applyUpdate, emptyBook, topLevels, useBook } from './book';

const snapshot = applySnapshot({
  e: 'depthSnapshot', seq: 5, s: 'SOL_USDT',
  b: [['9900', '3'], ['10000', '2'], ['9800', '0']],
  a: [['10200', '4'], ['10100', '1']],
});

describe('book reducers', () => {
  it('builds levels from a snapshot and drops zero-quantity rows', () => {
    expect(snapshot.seq).toBe(5);
    expect([...snapshot.bids.keys()].sort()).toEqual(['10000', '9900']);
    expect(snapshot.asks.size).toBe(2);
  });

  it('applies an update to a copy: change, add, remove, and mark what moved', () => {
    const next = applyUpdate(snapshot, { e: 'depthUpdate', seq: 6, s: 'SOL_USDT', b: [['10000', '7'], ['10050', '1'], ['9900', '0']], a: [['10100', '0']] });
    expect(next.seq).toBe(6);
    expect(next.bids.get('10000')).toBe('7');
    expect(next.bids.get('10050')).toBe('1');
    expect(next.bids.has('9900')).toBe(false);
    expect(next.asks.has('10100')).toBe(false);
    expect([...next.changed].sort()).toEqual(['10000', '10050', '10100', '9900']);
    expect(snapshot.bids.get('10000')).toBe('2'); // the old book is not mutated
    expect(snapshot.seq).toBe(5);
  });
});

describe('topLevels', () => {
  it('orders bids high to low and asks low to high, with running totals and the spread', () => {
    const view = topLevels(snapshot, 20);
    expect(view.bids.map((r) => r.price)).toEqual(['10000', '9900']);
    expect(view.asks.map((r) => r.price)).toEqual(['10100', '10200']);
    expect(view.bids.map((r) => r.cumulative)).toEqual(['2', '5']);
    expect(view.asks.map((r) => r.cumulative)).toEqual(['1', '5']);
    expect(view.spread).toBe('100');
  });

  it('sorts prices as numbers, not as text', () => {
    const book = applySnapshot({ e: 'depthSnapshot', seq: 1, s: 'X_Y', b: [['9', '1'], ['100', '1'], ['25', '1']], a: [] });
    expect(topLevels(book, 20).bids.map((r) => r.price)).toEqual(['100', '25', '9']);
  });

  it('keeps only the best n, and has no spread when a side is empty', () => {
    expect(topLevels(snapshot, 1).bids).toHaveLength(1);
    expect(topLevels(emptyBook(), 20)).toEqual({ bids: [], asks: [], spread: null });
  });

  it('is exact on amounts a float cannot represent', () => {
    const book = applySnapshot({ e: 'depthSnapshot', seq: 1, s: 'X_Y', b: [['1', '9007199254740993'], ['2', '9007199254740993']], a: [] });
    expect(topLevels(book, 20).bids.at(-1)!.cumulative).toBe('18014398509481986');
  });
});

describe('useBook', () => {
  it('follows snapshot, update and resync events', () => {
    useBook.getState().setMarket('SOL_USDT');
    expect(useBook.getState().synced).toBe(false);
    useBook.getState().onEvent({ kind: 'snapshot', frame: { e: 'depthSnapshot', seq: 1, s: 'SOL_USDT', b: [['100', '1']], a: [] } });
    expect(useBook.getState().synced).toBe(true);
    useBook.getState().onEvent({ kind: 'update', frame: { e: 'depthUpdate', seq: 2, s: 'SOL_USDT', b: [['100', '5']], a: [] } });
    expect(useBook.getState().book.bids.get('100')).toBe('5');
    useBook.getState().onEvent({ kind: 'resync' });
    expect(useBook.getState().synced).toBe(false);
    useBook.getState().setMarket('ETH_USDT');
    expect(useBook.getState().book.bids.size).toBe(0);
  });
});
