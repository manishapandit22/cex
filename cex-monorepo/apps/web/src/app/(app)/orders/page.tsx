'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { OrderDto, TradeDto } from '@cex/types';
import { Button } from '@/components/ui/button';
import { Table, type Column } from '@/components/ui/table';
import { Tabs } from '@/components/ui/tabs';
import { toast } from '@/components/ui/toast';
import { api } from '@/lib/client';
import { toCsv, downloadCsv, type CsvColumn } from '@/lib/csv';
import { isFiltered, noFilters, rangeError, toQuery, type HistoryFilters } from '@/lib/filters';
import { formatAmount, formatPrice, formatQty } from '@/lib/format';
import { describeError } from '@/lib/messages';
import { fetchAll, usePaged } from '@/lib/use-paged';
import { cn } from '@/lib/cn';
import { useMarket } from '@/stores/market';

type Kind = 'orders' | 'trades';
const EXPORT_LIMIT = 5000;
const when = (iso: string): string => new Date(iso).toLocaleString([], { hour12: false });
const tone = (side: string): string => (side === 'BUY' ? 'text-up' : 'text-down');

const selectClass = 'h-9 w-full rounded border border-border bg-surface-2 px-3 text-sm';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block space-y-1 text-xs text-muted"><span>{label}</span>{children}</label>;
}

export default function OrdersPage() {
  const markets = useMarket((state) => state.markets);
  const marketStatus = useMarket((state) => state.status);
  const loadMarkets = useMarket((state) => state.load);
  const [kind, setKind] = useState<Kind>('orders');
  const [filters, setFilters] = useState<HistoryFilters>(noFilters);
  const [exporting, setExporting] = useState(false);
  useEffect(() => { if (marketStatus === 'idle') void loadMarkets(); }, [marketStatus, loadMarkets]);

  const problem = rangeError(filters);
  const query = useMemo(() => toQuery(filters, kind), [filters, kind]);
  const key = `${kind}:${JSON.stringify(query)}`;
  const meta = (symbol: string) => markets.find((m) => m.symbol === symbol);

  const fetchOrders = useCallback(async (cursor: string | undefined) => {
    const page = await api.orderHistory({ ...query, cursor, limit: 25 });
    return { items: page.orders, nextCursor: page.nextCursor };
  }, [query]);
  const fetchTrades = useCallback(async (cursor: string | undefined) => {
    const page = await api.myTrades({ ...query, cursor, limit: 25 });
    return { items: page.trades, nextCursor: page.nextCursor };
  }, [query]);
  const orders = usePaged<OrderDto>(fetchOrders, kind === 'orders' && !problem, key);
  const trades = usePaged<TradeDto>(fetchTrades, kind === 'trades' && !problem, key);

  const set = <K extends keyof HistoryFilters>(field: K) => (value: HistoryFilters[K]): void => setFilters((current) => ({ ...current, [field]: value }));

  const orderColumns: Column<OrderDto>[] = [
    { key: 'time', header: 'Time', cell: (o) => <span className="text-muted">{when(o.createdAt)}</span> },
    { key: 'market', header: 'Market', cell: (o) => o.market.replace('_', '/') },
    { key: 'side', header: 'Side', cell: (o) => <span className={tone(o.side)}>{o.side === 'BUY' ? 'Buy' : 'Sell'}</span> },
    { key: 'type', header: 'Type', cell: (o) => (o.type === 'LIMIT' ? 'Limit' : 'Market') },
    { key: 'price', header: 'Price', align: 'right', cell: (o) => (o.price === null ? 'Market' : formatPrice(o.price, meta(o.market)?.tickSize)) },
    { key: 'qty', header: 'Quantity', align: 'right', cell: (o) => formatQty(o.quantity === '0' && o.quoteQuantity ? o.quoteQuantity : o.quantity, meta(o.market)?.lotSize) },
    { key: 'filled', header: 'Filled', align: 'right', cell: (o) => formatQty(o.filledQuantity, meta(o.market)?.lotSize) },
    { key: 'status', header: 'Status', cell: (o) => <span className="text-muted">{o.status.replace('_', ' ').toLowerCase()}</span> },
  ];
  const tradeColumns: Column<TradeDto>[] = [
    { key: 'time', header: 'Time', cell: (t) => <span className="text-muted">{when(t.createdAt)}</span> },
    { key: 'market', header: 'Market', cell: (t) => t.market.replace('_', '/') },
    { key: 'side', header: 'Side', cell: (t) => <span className={tone(t.side)}>{t.side === 'BUY' ? 'Buy' : 'Sell'}</span> },
    { key: 'role', header: 'Role', cell: (t) => t.role.toLowerCase() },
    { key: 'price', header: 'Price', align: 'right', cell: (t) => formatPrice(t.price, meta(t.market)?.tickSize) },
    { key: 'qty', header: 'Quantity', align: 'right', cell: (t) => formatQty(t.quantity, meta(t.market)?.lotSize) },
    { key: 'fee', header: 'Fee', align: 'right', cell: (t) => formatAmount(t.fee) },
  ];

  // The export covers everything the current filters match, not only the pages already on screen.
  async function exportCsv(): Promise<void> {
    setExporting(true);
    try {
      if (kind === 'orders') {
        const { items, truncated } = await fetchAll(fetchOrders, EXPORT_LIMIT);
        const columns: CsvColumn<OrderDto>[] = [
          { header: 'Time', value: (o) => o.createdAt }, { header: 'Order ID', value: (o) => o.orderId }, { header: 'Client order ID', value: (o) => o.clientOrderId },
          { header: 'Market', value: (o) => o.market }, { header: 'Side', value: (o) => o.side }, { header: 'Type', value: (o) => o.type },
          { header: 'Price', value: (o) => (o.price === null ? '' : formatPrice(o.price, meta(o.market)?.tickSize, { grouped: false })) },
          { header: 'Quantity', value: (o) => formatQty(o.quantity, meta(o.market)?.lotSize, { grouped: false }) },
          { header: 'Filled', value: (o) => formatQty(o.filledQuantity, meta(o.market)?.lotSize, { grouped: false }) },
          { header: 'Status', value: (o) => o.status },
        ];
        downloadCsv('orders.csv', toCsv(items, columns));
        toast.success(truncated ? `Exported the newest ${EXPORT_LIMIT} orders (there are more).` : `Exported ${items.length} orders.`);
      } else {
        const { items, truncated } = await fetchAll(fetchTrades, EXPORT_LIMIT);
        const columns: CsvColumn<TradeDto>[] = [
          { header: 'Time', value: (t) => t.createdAt }, { header: 'Trade ID', value: (t) => t.tradeId }, { header: 'Order ID', value: (t) => t.orderId },
          { header: 'Market', value: (t) => t.market }, { header: 'Side', value: (t) => t.side }, { header: 'Role', value: (t) => t.role },
          { header: 'Price', value: (t) => formatPrice(t.price, meta(t.market)?.tickSize, { grouped: false }) },
          { header: 'Quantity', value: (t) => formatQty(t.quantity, meta(t.market)?.lotSize, { grouped: false }) },
          { header: 'Fee', value: (t) => formatAmount(t.fee, { grouped: false }) },
        ];
        downloadCsv('trades.csv', toCsv(items, columns));
        toast.success(truncated ? `Exported the newest ${EXPORT_LIMIT} trades (there are more).` : `Exported ${items.length} trades.`);
      }
    } catch (error) {
      toast.error(describeError(error));
    } finally {
      setExporting(false);
    }
  }

  const list = kind === 'orders' ? orders : trades;
  return (
    <main className="mx-auto max-w-5xl space-y-4 p-4">
      <header className="pt-4"><h1 className="text-2xl font-semibold">Orders</h1><p className="text-sm text-muted">Finished orders and your trades, with fees.</p></header>
      <Tabs<Kind> label="Order lists" value={kind} onChange={setKind} items={[{ id: 'orders', label: 'Order history' }, { id: 'trades', label: 'Trade history' }]} />

      <form aria-label="Filters" onSubmit={(event) => event.preventDefault()} className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Field label="Market">
          <select value={filters.market} onChange={(e) => set('market')(e.target.value)} className={selectClass}>
            <option value="">All markets</option>{markets.map((m) => <option key={m.symbol} value={m.symbol}>{m.symbol.replace('_', '/')}</option>)}
          </select>
        </Field>
        <Field label="Side">
          <select value={filters.side} onChange={(e) => set('side')(e.target.value as HistoryFilters['side'])} className={selectClass}>
            <option value="">Buy and sell</option><option value="BUY">Buy</option><option value="SELL">Sell</option>
          </select>
        </Field>
        {kind === 'orders' && (
          <Field label="Status">
            <select value={filters.status} onChange={(e) => set('status')(e.target.value as HistoryFilters['status'])} className={selectClass}>
              <option value="">Any</option><option value="FILLED">Filled</option><option value="CANCELLED">Cancelled</option><option value="REJECTED">Rejected</option>
            </select>
          </Field>
        )}
        <Field label="From"><input type="date" value={filters.from} max={filters.to || undefined} onChange={(e) => set('from')(e.target.value)} className={selectClass} /></Field>
        <Field label="To"><input type="date" value={filters.to} min={filters.from || undefined} onChange={(e) => set('to')(e.target.value)} className={selectClass} /></Field>
        <div className="flex items-end gap-2">
          <Button variant="ghost" onClick={() => setFilters(noFilters)} disabled={!isFiltered(filters)}>Clear</Button>
          <Button variant="secondary" loading={exporting} disabled={!!problem} onClick={() => void exportCsv()}>Export CSV</Button>
        </div>
      </form>
      {problem && <p role="alert" className="text-sm text-down">{problem}</p>}

      <section aria-label={kind === 'orders' ? 'Order history' : 'Trade history'} className="rounded-lg border border-border bg-surface">
        {kind === 'orders'
          ? <Table caption="Order history" rows={orders.items} rowKey={(o) => o.orderId} loading={orders.status === 'loading' || orders.status === 'idle'} error={orders.error} onRetry={() => void orders.load(false)} empty={isFiltered(filters) ? 'No orders match these filters.' : 'No finished orders yet.'} columns={orderColumns} />
          : <Table caption="Trade history" rows={trades.items} rowKey={(t) => t.tradeId} loading={trades.status === 'loading' || trades.status === 'idle'} error={trades.error} onRetry={() => void trades.load(false)} empty={isFiltered(filters) ? 'No trades match these filters.' : 'You have not traded yet.'} columns={tradeColumns} />}
        <div className={cn('p-2 text-center', !list.hasMore && 'hidden')}>
          <Button variant="secondary" loading={list.status === 'loading'} onClick={() => void list.load(true)}>Load more</Button>
        </div>
      </section>
    </main>
  );
}
