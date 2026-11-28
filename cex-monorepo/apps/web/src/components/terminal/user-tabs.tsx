'use client';

import { useCallback, useEffect, useState } from 'react';
import type { MarketDto, OrderDto, TradeDto } from '@cex/types';
import { Button } from '@/components/ui/button';
import { Table, type Column } from '@/components/ui/table';
import { Tabs } from '@/components/ui/tabs';
import { toast } from '@/components/ui/toast';
import { api } from '@/lib/client';
import { barWidth, formatAmount, formatPrice, formatQty } from '@/lib/format';
import { describeError } from '@/lib/messages';
import { cn } from '@/lib/cn';
import { useBalances } from '@/stores/balances';
import { useOrders } from '@/stores/orders';

type Tab = 'open' | 'history' | 'trades' | 'balances';

const when = (iso: string): string => new Date(iso).toLocaleString([], { hour12: false });
const sideTone = (side: string): string => (side === 'BUY' ? 'text-up' : 'text-down');

/** A list read page by page from the server, with "Load more". */
function usePaged<T>(fetchPage: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>, active: boolean) {
  const [state, setState] = useState<{ items: T[]; cursor: string | null; status: 'idle' | 'loading' | 'ready' | 'error'; error: string | null }>({ items: [], cursor: null, status: 'idle', error: null });
  const load = useCallback(async (more: boolean) => {
    setState((s) => ({ ...s, status: 'loading', error: null }));
    try {
      const page = await fetchPage(more ? state.cursor ?? undefined : undefined);
      setState((s) => ({ items: more ? [...s.items, ...page.items] : page.items, cursor: page.nextCursor, status: 'ready', error: null }));
    } catch (error) {
      setState((s) => ({ ...s, status: 'error', error: describeError(error) }));
    }
  }, [fetchPage, state.cursor]);
  useEffect(() => { if (active && state.status === 'idle') void load(false); }, [active, state.status, load]);
  return { ...state, load, reset: () => setState({ items: [], cursor: null, status: 'idle', error: null }) };
}

export function UserTabs({ market }: { market: MarketDto }) {
  const [tab, setTab] = useState<Tab>('open');
  const open = useOrders();
  const balances = useBalances();
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());

  const fetchHistory = useCallback(async (cursor: string | undefined) => {
    const page = await api.orderHistory({ market: market.symbol, cursor, limit: 25 });
    return { items: page.orders, nextCursor: page.nextCursor };
  }, [market.symbol]);
  const fetchTrades = useCallback(async (cursor: string | undefined) => {
    const page = await api.myTrades({ market: market.symbol, cursor, limit: 25 });
    return { items: page.trades, nextCursor: page.nextCursor };
  }, [market.symbol]);
  const history = usePaged<OrderDto>(fetchHistory, tab === 'history');
  const trades = usePaged<TradeDto>(fetchTrades, tab === 'trades');
  // A new market or a new fill makes the finished lists stale; they are read again the next time they are opened.
  useEffect(() => { history.reset(); trades.reset(); }, [market.symbol]);

  async function cancel(order: OrderDto): Promise<void> {
    setCancelling((current) => new Set(current).add(order.orderId));
    try {
      await api.cancelOrder(order.orderId, order.market);
      toast.success('Order cancelled.');
      void balances.load();
    } catch (error) {
      toast.error(describeError(error));
      void open.load();
    } finally {
      setCancelling((current) => { const next = new Set(current); next.delete(order.orderId); return next; });
    }
  }

  const price = (value: string | null): string => formatPrice(value, market.tickSize);
  const orderColumns = (withCancel: boolean): Column<OrderDto>[] => [
    { key: 'time', header: 'Time', cell: (o) => <span className="text-muted">{when(o.createdAt)}</span> },
    { key: 'side', header: 'Side', cell: (o) => <span className={sideTone(o.side)}>{o.side === 'BUY' ? 'Buy' : 'Sell'}</span> },
    { key: 'type', header: 'Type', cell: (o) => (o.type === 'LIMIT' ? 'Limit' : 'Market') },
    { key: 'price', header: 'Price', align: 'right', cell: (o) => (o.price === null ? 'Market' : price(o.price)) },
    { key: 'qty', header: 'Quantity', align: 'right', cell: (o) => formatQty(o.quantity === '0' && o.quoteQuantity ? o.quoteQuantity : o.quantity, o.quantity === '0' ? undefined : market.lotSize) },
    {
      key: 'filled', header: 'Filled', align: 'right',
      cell: (o) => (
        <span className="relative inline-block min-w-[5rem]">
          <span aria-hidden className="absolute inset-y-0 left-0 bg-up/20" style={{ width: barWidth(o.filledQuantity, o.quantity) }} />
          <span className="relative">{formatQty(o.filledQuantity, market.lotSize)}</span>
        </span>
      ),
    },
    { key: 'status', header: 'Status', cell: (o) => <span className="text-muted">{o.status.replace('_', ' ').toLowerCase()}</span> },
    ...(withCancel ? [{
      key: 'cancel', header: <span className="sr-only">Cancel</span>, align: 'right' as const,
      cell: (o: OrderDto) => <Button variant="ghost" className="h-7 px-2 text-xs" loading={cancelling.has(o.orderId)} onClick={() => void cancel(o)} aria-label={`Cancel order ${o.orderId.slice(0, 8)}`}>Cancel</Button>,
    }] : []),
  ];

  const more = (list: { cursor: string | null; status: string; load(more: boolean): Promise<void> }) => list.cursor && (
    <div className="p-2 text-center"><Button variant="secondary" loading={list.status === 'loading'} onClick={() => void list.load(true)}>Load more</Button></div>
  );

  return (
    <section aria-label="Your account" className="rounded-lg border border-border bg-surface">
      <Tabs<Tab> label="Account tabs" value={tab} onChange={setTab} className="px-2" items={[
        { id: 'open', label: <>Open orders{open.open.length > 0 && <span className="ml-1 text-xs text-muted">({open.open.length})</span>}</> },
        { id: 'history', label: 'Order history' }, { id: 'trades', label: 'Trade history' }, { id: 'balances', label: 'Balances' },
      ]} />
      <div className={cn('min-h-[8rem]')}>
        {tab === 'open' && <Table caption="Open orders" rows={open.open.filter((o) => o.market === market.symbol)} rowKey={(o) => o.orderId} loading={open.status === 'loading' || open.status === 'idle'} error={open.error} onRetry={() => void open.load()} empty="You have no open orders." columns={orderColumns(true)} />}
        {tab === 'history' && <><Table caption="Order history" rows={history.items} rowKey={(o) => o.orderId} loading={history.status === 'loading' || history.status === 'idle'} error={history.error} onRetry={() => void history.load(false)} empty="No finished orders yet." columns={orderColumns(false)} />{more(history)}</>}
        {tab === 'trades' && (
          <>
            <Table caption="Trade history" rows={trades.items} rowKey={(t) => t.tradeId} loading={trades.status === 'loading' || trades.status === 'idle'} error={trades.error} onRetry={() => void trades.load(false)} empty="You have not traded yet." columns={[
              { key: 'time', header: 'Time', cell: (t) => <span className="text-muted">{when(t.createdAt)}</span> },
              { key: 'side', header: 'Side', cell: (t) => <span className={sideTone(t.side)}>{t.side === 'BUY' ? 'Buy' : 'Sell'}</span> },
              { key: 'role', header: 'Role', cell: (t) => t.role.toLowerCase() },
              { key: 'price', header: 'Price', align: 'right', cell: (t) => price(t.price) },
              { key: 'qty', header: 'Quantity', align: 'right', cell: (t) => formatQty(t.quantity, market.lotSize) },
              { key: 'fee', header: 'Fee', align: 'right', cell: (t) => formatAmount(t.fee) },
            ]} />
            {more(trades)}
          </>
        )}
        {tab === 'balances' && <Table caption="Balances" rows={Object.values(balances.byAsset)} rowKey={(b) => b.asset} loading={balances.status === 'loading' || balances.status === 'idle'} error={balances.error} onRetry={() => void balances.load()} empty="No balances yet." columns={[
          { key: 'asset', header: 'Asset', cell: (b) => b.asset },
          { key: 'available', header: 'Available', align: 'right', cell: (b) => formatAmount(b.available) },
          { key: 'locked', header: 'Locked', align: 'right', cell: (b) => formatAmount(b.locked) },
        ]} />}
      </div>
    </section>
  );
}
