'use client';

import { memo, useMemo } from 'react';
import type { MarketDto } from '@cex/types';
import { barWidth, formatPrice, formatQty } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Skeleton } from '@/components/ui/skeleton';
import { topLevels, useBook, type BookRow } from '@/stores/book';

const LEVELS = 20;

const Row = memo(function Row({ row, side, max, market, changed, onPick }: {
  row: BookRow; side: 'ask' | 'bid'; max: string; market: MarketDto; changed: boolean; onPick(price: string): void;
}) {
  const total = (BigInt(row.quantity) * BigInt(row.price)) / 100_000_000n; // this level's value in the quote asset
  return (
    <button
      type="button"
      onClick={() => onPick(row.price)}
      aria-label={`${side === 'ask' ? 'Sell' : 'Buy'} level at ${formatPrice(row.price, market.tickSize, { grouped: false })}`}
      className={cn('relative grid w-full grid-cols-3 px-3 py-0.5 text-right text-xs hover:bg-surface-2', changed && 'bg-accent/10')}
    >
      <span aria-hidden className={cn('absolute inset-y-0 right-0', side === 'ask' ? 'bg-down/15' : 'bg-up/15')} style={{ width: barWidth(row.cumulative, max) }} />
      <span className={cn('tabular relative text-left', side === 'ask' ? 'text-down' : 'text-up')}>{formatPrice(row.price, market.tickSize)}</span>
      <span className="tabular relative">{formatQty(row.quantity, market.lotSize)}</span>
      <span className="tabular relative text-muted">{formatQty(total.toString(), market.tickSize, { decimals: 2 })}</span>
    </button>
  );
});

/** Top 20 asks and bids from the depth stream, cumulative bars, the spread, and click-to-fill price. */
export function OrderBook({ market, onPickPrice }: { market: MarketDto; onPickPrice(price: string): void }) {
  const book = useBook((state) => state.book);
  const synced = useBook((state) => state.synced);
  const view = useMemo(() => topLevels(book, LEVELS), [book]);
  // Bars share one scale across both sides so the two halves are comparable.
  const max = useMemo(() => {
    const ends = [view.asks.at(-1)?.cumulative, view.bids.at(-1)?.cumulative].filter((v): v is string => v !== undefined).map(BigInt);
    return ends.length === 0 ? '0' : ends.reduce((a, b) => (a > b ? a : b)).toString();
  }, [view]);

  return (
    <section aria-label="Order book" className="flex h-full flex-col">
      <h2 className="px-3 py-2 text-sm font-medium">Order book</h2>
      <div className="grid grid-cols-3 px-3 pb-1 text-right text-xs text-muted">
        <span className="text-left">Price ({market.quoteAsset})</span><span>Qty ({market.baseAsset})</span><span>Total</span>
      </div>
      {!synced && book.seq === null ? (
        <div className="space-y-1 px-3" aria-busy="true">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-4 w-full" />)}</div>
      ) : (
        <div className="flex-1 overflow-hidden">
          <div className="flex flex-col-reverse" data-testid="asks">
            {view.asks.map((row) => <Row key={row.price} row={row} side="ask" max={max} market={market} changed={book.changed.has(row.price)} onPick={onPickPrice} />)}
          </div>
          <div className="tabular border-y border-border bg-surface-2 px-3 py-1 text-center text-xs text-muted" data-testid="spread">
            {view.spread === null ? 'Spread —' : `Spread ${formatPrice(view.spread, market.tickSize)}`}
          </div>
          <div data-testid="bids">
            {view.bids.map((row) => <Row key={row.price} row={row} side="bid" max={max} market={market} changed={book.changed.has(row.price)} onPick={onPickPrice} />)}
          </div>
          {view.asks.length === 0 && view.bids.length === 0 && <p className="px-3 py-6 text-center text-sm text-muted">No orders yet.</p>}
        </div>
      )}
      {!synced && book.seq !== null && <p role="status" className="px-3 py-1 text-xs text-accent">Resyncing…</p>}
    </section>
  );
}
