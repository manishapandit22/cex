import { describe, expect, it } from 'vitest';
import type { MarketDto, TickerSnapshot } from '@cex/types';
import { csvCell, toCsv } from './csv';
import { isFiltered, noFilters, rangeError, toQuery } from './filters';
import { searchMarkets, sortMarkets, type MarketRow } from './markets-table';
import { sparklinePoints, sparklineUp } from './sparkline';

describe('CSV export', () => {
  it('quotes commas, quotes and newlines, and uses CRLF with a header row', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(12345678901234567890n)).toBe('12345678901234567890');
    const csv = toCsv([{ a: 'x', b: 1 }, { a: 'y,z', b: 2 }], [{ header: 'A', value: (r) => r.a }, { header: 'B', value: (r) => r.b }]);
    expect(csv).toBe('A,B\r\nx,1\r\n"y,z",2\r\n');
  });

  it('defuses spreadsheet formulas in anything a user controls', () => {
    for (const evil of ['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)', '\tcmd', '\rcmd']) {
      const cell = csvCell(evil);
      expect(cell.replace(/^"/, '').startsWith("'"), JSON.stringify(evil)).toBe(true);
    }
    expect(csvCell('-')).toBe("'-");
    expect(csvCell(-5)).toBe("'-5"); // a negative number is also text to a spreadsheet; the minus is kept visible
    expect(csvCell('safe=text')).toBe('safe=text');
  });

  it('writes only a header for no rows', () => {
    expect(toCsv([], [{ header: 'A', value: () => '' }])).toBe('A\r\n');
  });
});

describe('sparklinePoints', () => {
  it('scales prices into the box with BigInt: low at the bottom, high at the top, evenly spaced', () => {
    expect(sparklinePoints(['100', '200', '150'], 100, 20)).toBe('0.00,20.00 50.00,0.00 100.00,10.00');
  });

  it('draws a flat line mid-height when nothing moves, and nothing for fewer than two points', () => {
    expect(sparklinePoints(['5', '5', '5'], 10, 10)).toBe('0.00,5.00 5.00,5.00 10.00,5.00');
    expect(sparklinePoints(['5'], 10, 10)).toBe('');
    expect(sparklinePoints([], 10, 10)).toBe('');
    expect(sparklinePoints(['x', 'y'], 10, 10)).toBe('');
  });

  it('is exact above the float-safe range, and never prints NaN', () => {
    const points = sparklinePoints(['9007199254740993', '9007199254740995'], 10, 10);
    expect(points).toBe('0.00,10.00 10.00,0.00');
    expect(points).not.toMatch(/NaN|Infinity/);
  });

  it('says whether the line ended above its start', () => {
    expect(sparklineUp(['100', '90', '110'])).toBe(true);
    expect(sparklineUp(['100', '110', '90'])).toBe(false);
    expect(sparklineUp([])).toBe(true);
  });
});

const market = (symbol: string): MarketDto => {
  const [baseAsset = '', quoteAsset = ''] = symbol.split('_');
  return { symbol, baseAsset, quoteAsset, tickSize: '1000000', lotSize: '100000', minNotional: '100000000', makerFeeBps: 8, takerFeeBps: 10, status: 'ACTIVE' };
};
const ticker = (symbol: string, last: string, open: string, volume: string): TickerSnapshot => ({ market: symbol, last, open24h: open, high24h: last, low24h: open, volume24h: volume, ts: 1 });
const rows: MarketRow[] = [
  { market: market('SOL_USDT'), ticker: ticker('SOL_USDT', '14000000000', '13000000000', '500000000000'), closes: [] },
  { market: market('BTC_USDT'), ticker: ticker('BTC_USDT', '9000000000000', '9900000000000', '20000000000'), closes: [] },
  { market: market('ETH_USDT'), ticker: ticker('ETH_USDT', '300000000000', '300000000000', '9000000000000'), closes: [] },
  { market: market('DOGE_USDT'), ticker: undefined, closes: [] },
];
const order = (list: MarketRow[]): string[] => list.map((row) => row.market.symbol);

describe('sortMarkets', () => {
  it('sorts by symbol, price, change and volume as numbers, either way', () => {
    expect(order(sortMarkets(rows, 'symbol', 'asc'))).toEqual(['BTC_USDT', 'DOGE_USDT', 'ETH_USDT', 'SOL_USDT']);
    expect(order(sortMarkets(rows, 'last', 'desc'))).toEqual(['BTC_USDT', 'ETH_USDT', 'SOL_USDT', 'DOGE_USDT']);
    expect(order(sortMarkets(rows, 'last', 'asc'))).toEqual(['SOL_USDT', 'ETH_USDT', 'BTC_USDT', 'DOGE_USDT']);
    expect(order(sortMarkets(rows, 'volume', 'desc'))).toEqual(['ETH_USDT', 'SOL_USDT', 'BTC_USDT', 'DOGE_USDT']);
    expect(order(sortMarkets(rows, 'change', 'desc'))).toEqual(['SOL_USDT', 'ETH_USDT', 'BTC_USDT', 'DOGE_USDT']);
  });

  it('keeps markets with no ticker last in either direction, and does not change the input', () => {
    expect(order(sortMarkets(rows, 'volume', 'asc')).at(-1)).toBe('DOGE_USDT');
    expect(order(rows)[0]).toBe('SOL_USDT');
  });

  it('compares prices as numbers, not text ("9" is less than "10")', () => {
    const two = [{ market: market('A_B'), ticker: ticker('A_B', '9', '9', '1'), closes: [] }, { market: market('C_D'), ticker: ticker('C_D', '10', '10', '1'), closes: [] }];
    expect(order(sortMarkets(two, 'last', 'asc'))).toEqual(['A_B', 'C_D']);
  });
});

describe('searchMarkets', () => {
  it('finds by symbol or asset, ignoring case and separators', () => {
    expect(order(searchMarkets(rows, 'sol'))).toEqual(['SOL_USDT']);
    expect(order(searchMarkets(rows, 'SOL/USDT'))).toEqual(['SOL_USDT']);
    expect(order(searchMarkets(rows, 'sol usdt'))).toEqual(['SOL_USDT']);
    expect(order(searchMarkets(rows, 'usdt'))).toHaveLength(4);
    expect(searchMarkets(rows, 'nope')).toEqual([]);
    expect(searchMarkets(rows, '   ')).toHaveLength(4);
  });
});

describe('history filters', () => {
  it('builds the API query, leaving out anything unset', () => {
    expect(toQuery(noFilters, 'orders')).toEqual({});
    expect(toQuery({ ...noFilters, market: 'SOL_USDT', side: 'BUY', status: 'FILLED' }, 'orders')).toEqual({ market: 'SOL_USDT', side: 'BUY', status: 'FILLED' });
    expect(toQuery({ ...noFilters, status: 'FILLED' }, 'trades')).toEqual({}); // trades have no status
  });

  it('turns days into instants covering the whole day in local time', () => {
    const query = toQuery({ ...noFilters, from: '2026-03-01', to: '2026-03-01' }, 'orders');
    expect(new Date(query.from!).getTime()).toBe(new Date(2026, 2, 1, 0, 0, 0, 0).getTime());
    expect(new Date(query.to!).getTime()).toBe(new Date(2026, 2, 1, 23, 59, 59, 999).getTime());
    expect(new Date(query.to!).getTime()).toBeGreaterThan(new Date(query.from!).getTime());
    expect(query.from).toMatch(/Z$/);
  });

  it('drops malformed days and reports a reversed range', () => {
    expect(toQuery({ ...noFilters, from: 'yesterday', to: '2026-13-45x' }, 'orders')).toEqual({});
    expect(rangeError({ ...noFilters, from: '2026-03-02', to: '2026-03-01' })).toMatch(/after/);
    expect(rangeError({ ...noFilters, from: '2026-03-01', to: '2026-03-01' })).toBeNull();
    expect(rangeError({ ...noFilters, from: '2026-03-01' })).toBeNull();
    expect(isFiltered(noFilters)).toBe(false);
    expect(isFiltered({ ...noFilters, side: 'SELL' })).toBe(true);
  });
});
