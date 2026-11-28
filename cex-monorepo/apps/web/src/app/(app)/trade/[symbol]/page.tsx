'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { MarketTrades } from '@/components/terminal/market-trades';
import { OrderBook } from '@/components/terminal/order-book';
import { OrderPanel, type PriceFill } from '@/components/terminal/order-panel';
import { PriceChart } from '@/components/terminal/price-chart';
import { TickerHeader } from '@/components/terminal/ticker-header';
import { UserTabs } from '@/components/terminal/user-tabs';
import { Skeleton } from '@/components/ui/skeleton';
import { useTerminal } from '@/lib/use-terminal';
import { useConnection } from '@/stores/connection';
import { useMarket } from '@/stores/market';

/** Section 8.2: chart, order book and trades, order panel, and the account tabs. Three columns on a wide screen, stacked below. */
export default function TerminalPage() {
  const symbol = decodeURIComponent(String(useParams<{ symbol: string }>().symbol));
  const status = useMarket((state) => state.status);
  const markets = useMarket((state) => state.markets);
  const ticker = useMarket((state) => state.tickers[symbol]);
  const load = useMarket((state) => state.load);
  const stale = useConnection((state) => state.stale);
  const [fill, setFill] = useState<PriceFill | null>(null);
  useTerminal(symbol);
  useEffect(() => { if (status === 'idle') void load(); }, [status, load]);

  const market = markets.find((m) => m.symbol === symbol);
  if (!market) {
    return (
      <main className="mx-auto max-w-md p-6 text-center">
        {status === 'ready' || status === 'error' ? (
          <>
            <h1 className="text-lg font-semibold">{status === 'error' ? 'Could not load markets' : 'Market not found'}</h1>
            <p className="mb-3 text-sm text-muted">{status === 'error' ? 'Check your connection and try again.' : `There is no market called ${symbol}.`}</p>
            {status === 'error' ? <button type="button" className="text-accent underline" onClick={() => void load()}>Retry</button> : <Link href="/trade" className="text-accent underline">Pick a market</Link>}
          </>
        ) : <div aria-busy="true" className="space-y-3"><Skeleton className="h-6 w-1/2" /><Skeleton className="h-64 w-full" /></div>}
      </main>
    );
  }

  return (
    <main className="relative">
      <TickerHeader market={market} ticker={ticker} />
      <div className="grid gap-px bg-border lg:grid-cols-[minmax(0,1fr)_320px_300px]">
        <div className="bg-background lg:row-span-2"><PriceChart symbol={symbol} /></div>
        <div className="max-h-[420px] overflow-hidden bg-background"><OrderBook market={market} onPickPrice={(price) => setFill({ price, nonce: Date.now() })} /></div>
        <div className="bg-background lg:row-span-2"><OrderPanel market={market} fill={fill} /></div>
        <div className="max-h-[300px] overflow-hidden bg-background"><MarketTrades market={market} /></div>
      </div>
      <div className="p-3"><UserTabs market={market} /></div>
      {stale && (
        <div role="alert" className="pointer-events-none fixed inset-x-0 top-14 z-40 mx-auto w-fit rounded border border-accent/60 bg-surface px-4 py-2 text-sm text-accent shadow-lg">
          No updates for 10 seconds. The data on screen may be out of date.
        </div>
      )}
    </main>
  );
}
