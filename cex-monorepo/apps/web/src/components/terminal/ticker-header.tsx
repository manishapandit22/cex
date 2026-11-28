'use client';

import type { MarketDto, TickerSnapshot } from '@cex/types';
import { changeBps, formatCompact, formatPct, formatPrice } from '@/lib/format';
import { cn } from '@/lib/cn';
import { ConnectionBadge } from './connection-badge';

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="hidden min-w-0 md:block"><dt className="text-xs text-muted">{label}</dt><dd className="tabular truncate text-sm">{value}</dd></div>;
}

/** Last price, 24h change, high, low and volume for the market, plus a banner when the market is halted. */
export function TickerHeader({ market, ticker }: { market: MarketDto; ticker: TickerSnapshot | undefined }) {
  const bps = ticker ? changeBps(ticker.last, ticker.open24h) : null;
  const up = bps !== null && bps >= 0n;
  const price = (value: string | undefined): string => formatPrice(value, market.tickSize);
  return (
    <section aria-label={`${market.symbol} ticker`} className="border-b border-border bg-surface px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <h1 className="text-lg font-semibold">{market.baseAsset}<span className="text-muted">/{market.quoteAsset}</span></h1>
        <div>
          <p className={cn('tabular text-xl', bps === null ? 'text-text' : up ? 'text-up' : 'text-down')} data-testid="last-price">{price(ticker?.last)}</p>
        </div>
        <div>
          <p className="text-xs text-muted">24h change</p>
          <p className={cn('tabular text-sm', bps === null ? 'text-muted' : up ? 'text-up' : 'text-down')} data-testid="change">{formatPct(bps)}</p>
        </div>
        <dl className="flex gap-6">
          <Stat label="24h high" value={price(ticker?.high24h)} />
          <Stat label="24h low" value={price(ticker?.low24h)} />
          <Stat label={`24h volume (${market.baseAsset})`} value={formatCompact(ticker?.volume24h)} />
        </dl>
        <div className="ml-auto"><ConnectionBadge /></div>
      </div>
      {market.status !== 'ACTIVE' && (
        <p role="status" className="mt-2 rounded border border-down/50 bg-down/10 px-3 py-1.5 text-sm text-down">
          Market halted. New orders are paused; you can still cancel open orders.
        </p>
      )}
    </section>
  );
}
