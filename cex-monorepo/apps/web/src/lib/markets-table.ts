import type { MarketDto, TickerSnapshot } from '@cex/types';
import { changeBps } from './format';

export interface MarketRow {
  market: MarketDto;
  ticker: TickerSnapshot | undefined;
  /** Hourly closes, oldest first, for the sparkline. */
  closes: string[];
}

export type SortKey = 'symbol' | 'last' | 'change' | 'volume';
export type SortDir = 'asc' | 'desc';

const big = (value: string | undefined): bigint => (value !== undefined && /^\d+$/.test(value) ? BigInt(value) : 0n);

/** Sort values as numbers. Markets with no data sort after the ones that have it, whichever way the list is ordered. */
function sortValue(row: MarketRow, key: SortKey): bigint | string | null {
  if (key === 'symbol') return row.market.symbol;
  if (!row.ticker) return null;
  if (key === 'last') return big(row.ticker.last);
  if (key === 'volume') return big(row.ticker.volume24h);
  return changeBps(row.ticker.last, row.ticker.open24h);
}

export function sortMarkets(rows: readonly MarketRow[], key: SortKey, dir: SortDir): MarketRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = sortValue(a, key);
    const y = sortValue(b, key);
    if (x === null && y === null) return a.market.symbol < b.market.symbol ? -1 : 1;
    if (x === null) return 1;
    if (y === null) return -1;
    const order = x < y ? -1 : x > y ? 1 : 0;
    return order !== 0 ? order * sign : a.market.symbol < b.market.symbol ? -1 : 1;
  });
}

/** Case-insensitive match on the symbol or either asset; "sol", "SOL/USDT" and "sol_usdt" all find SOL_USDT. */
export function searchMarkets(rows: readonly MarketRow[], query: string): MarketRow[] {
  const needle = query.trim().toLowerCase().replace(/[/\s-]+/g, '_');
  if (needle === '') return [...rows];
  return rows.filter(({ market }) => `${market.symbol} ${market.baseAsset} ${market.quoteAsset}`.toLowerCase().includes(needle));
}
