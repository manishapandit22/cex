'use client';

import type { MarketDto } from '@cex/types';
import { Table } from '@/components/ui/table';
import { cn } from '@/lib/cn';
import { formatPrice, formatQty } from '@/lib/format';
import { useTrades } from '@/stores/trades';

const time = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour12: false });

/** The last 50 trades, coloured by the taker's side: green when a buyer took liquidity, red when a seller did. */
export function MarketTrades({ market }: { market: MarketDto }) {
  const trades = useTrades((state) => state.trades);
  const status = useTrades((state) => state.status);
  return (
    <section aria-label="Market trades" className="flex h-full flex-col">
      <h2 className="px-3 py-2 text-sm font-medium">Market trades</h2>
      <div className="flex-1 overflow-y-auto">
        <Table
          caption="Recent trades"
          rows={trades}
          rowKey={(trade) => trade.tradeId}
          loading={status === 'loading' || status === 'idle'}
          empty="No trades yet."
          columns={[
            { key: 'price', header: `Price (${market.quoteAsset})`, cell: (t) => <span className={cn(t.side === 'BUY' ? 'text-up' : 'text-down')}>{formatPrice(t.price, market.tickSize)}</span> },
            { key: 'qty', header: `Qty (${market.baseAsset})`, align: 'right', cell: (t) => formatQty(t.quantity, market.lotSize) },
            { key: 'time', header: 'Time', align: 'right', cell: (t) => <span className="text-muted">{time(t.time)}</span> },
          ]}
        />
      </div>
    </section>
  );
}
