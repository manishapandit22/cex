'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import type { MarketDto, TickerSnapshot } from '@cex/types';
import { Input } from '@/components/ui/input';
import { Table, type Column } from '@/components/ui/table';
import { api, ws } from '@/lib/client';
import { changeBps, formatCompact, formatPct, formatPrice } from '@/lib/format';
import { describeError } from '@/lib/messages';
import { searchMarkets, sortMarkets, type MarketRow, type SortDir, type SortKey } from '@/lib/markets-table';
import { sparklinePoints, sparklineUp } from '@/lib/sparkline';
import { cn } from '@/lib/cn';
import { useMarket } from '@/stores/market';

const W = 96;
const H = 28;

function Sparkline({ closes }: { closes: string[] }) {
  const points = sparklinePoints(closes, W, H);
  if (points === '') return <span className="text-muted">—</span>;
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="24 hour price trend" className="inline-block">
      <polyline points={points} fill="none" strokeWidth="1.5" className={sparklineUp(closes) ? 'stroke-up' : 'stroke-down'} />
    </svg>
  );
}

/** Pairs with last price, 24h change and volume, a sparkline, sorting and search. Prices tick live from the ticker streams. */
export function MarketsList() {
  const { markets, status, error, load, tickers, setTicker } = useMarket();
  const [closes, setCloses] = useState<Record<string, string[]>>({});
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: 'volume', dir: 'desc' });
  const [tickerError, setTickerError] = useState<string | null>(null);

  useEffect(() => { if (status === 'idle') void load(); }, [status, load]);

  // First fill: every ticker in one call, and an hourly series per market for the sparkline.
  useEffect(() => {
    if (markets.length === 0) return;
    let cancelled = false;
    api.tickers().then(({ tickers: list }) => { if (!cancelled) for (const t of list) setTicker(t); })
      .catch((e: unknown) => { if (!cancelled) setTickerError(describeError(e)); });
    for (const market of markets) {
      api.klines(market.symbol, '1h', 24)
        .then(({ klines }) => { if (!cancelled) setCloses((current) => ({ ...current, [market.symbol]: klines.map((k) => k.c) })); })
        .catch(() => undefined); // a missing sparkline is not worth an error
    }
    return () => { cancelled = true; };
  }, [markets, setTicker]);

  // Then live: one ticker subscription per market. The socket is public; no sign-in is needed.
  useEffect(() => {
    if (markets.length === 0) return;
    const client = ws();
    client.connect();
    const offs = markets.map((m) => client.subscribe(`ticker@${m.symbol}`, (frame) => setTicker({
      market: frame.market, last: frame.last, open24h: frame.open24h, high24h: frame.high24h, low24h: frame.low24h, volume24h: frame.volume24h, ts: frame.ts,
    })));
    return () => { for (const off of offs) off(); };
  }, [markets, setTicker]);

  const rows: MarketRow[] = useMemo(() => sortMarkets(
    searchMarkets(markets.map((market: MarketDto) => ({ market, ticker: tickers[market.symbol] as TickerSnapshot | undefined, closes: closes[market.symbol] ?? [] })), query),
    sort.key, sort.dir,
  ), [markets, tickers, closes, query, sort]);

  const sortable = (key: SortKey, label: string): React.ReactNode => (
    <button type="button" onClick={() => setSort((s) => ({ key, dir: s.key === key && s.dir === 'desc' ? 'asc' : 'desc' }))} className="inline-flex items-center gap-1 hover:text-text"
      aria-label={`Sort by ${label}`}>
      {label}{sort.key === key && <span aria-hidden>{sort.dir === 'asc' ? '▲' : '▼'}</span>}
    </button>
  );

  const columns: Column<MarketRow>[] = [
    { key: 'pair', header: sortable('symbol', 'Pair'), cell: (r) => <Link href={`/trade/${r.market.symbol}`} className="font-medium hover:text-accent">{r.market.baseAsset}<span className="text-muted">/{r.market.quoteAsset}</span>{r.market.status !== 'ACTIVE' && <span className="ml-2 rounded bg-down/15 px-1.5 text-xs text-down">Halted</span>}</Link> },
    { key: 'last', header: sortable('last', 'Last price'), align: 'right', cell: (r) => formatPrice(r.ticker?.last, r.market.tickSize) },
    {
      key: 'change', header: sortable('change', '24h change'), align: 'right',
      cell: (r) => {
        const bps = r.ticker ? changeBps(r.ticker.last, r.ticker.open24h) : null;
        return <span className={cn(bps === null ? 'text-muted' : bps >= 0n ? 'text-up' : 'text-down')}>{formatPct(bps)}</span>;
      },
    },
    { key: 'volume', header: sortable('volume', '24h volume'), align: 'right', cell: (r) => formatCompact(r.ticker?.volume24h) },
    { key: 'trend', header: <span className="sr-only">Trend</span>, align: 'right', cell: (r) => <Sparkline closes={r.closes} /> },
  ];

  return (
    <section aria-label="Markets" className="space-y-3">
      <div className="max-w-xs"><Input label="Search" type="search" placeholder="SOL, BTC/USDT…" value={query} onChange={(e) => setQuery(e.target.value)} /></div>
      {tickerError && <p role="alert" className="text-sm text-accent">Live prices are unavailable: {tickerError}</p>}
      <Table
        caption="Markets"
        rows={rows}
        rowKey={(r) => r.market.symbol}
        loading={status === 'loading' || status === 'idle'}
        error={status === 'error' ? error : null}
        onRetry={() => void load()}
        empty={query ? 'No markets match your search.' : 'No markets yet.'}
        columns={columns}
      />
    </section>
  );
}
