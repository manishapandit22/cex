'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { BalanceDto, WalletHistoryItem } from '@cex/types';
import { MoveFundsModal } from '@/components/move-funds-modal';
import { Button } from '@/components/ui/button';
import { Table } from '@/components/ui/table';
import { api } from '@/lib/client';
import { formatAmount } from '@/lib/format';
import { usePaged } from '@/lib/use-paged';
import { type MoveKind } from '@/lib/wallet-form';
import { useBalances } from '@/stores/balances';
import { useMarket } from '@/stores/market';

const when = (iso: string): string => new Date(iso).toLocaleString([], { hour12: false });

export default function WalletPage() {
  const { byAsset, status, error, load } = useBalances();
  const markets = useMarket((state) => state.markets);
  const marketStatus = useMarket((state) => state.status);
  const loadMarkets = useMarket((state) => state.load);
  const [dialog, setDialog] = useState<MoveKind | null>(null);
  // Bumped after a deposit or withdrawal so the history list is read again.
  const [version, setVersion] = useState(0);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (marketStatus === 'idle') void loadMarkets(); }, [marketStatus, loadMarkets]);

  // Assets people can move: every asset a market trades, plus anything already held.
  const assets = useMemo(() => [...new Set([...markets.flatMap((m) => [m.baseAsset, m.quoteAsset]), ...Object.keys(byAsset)])].sort(), [markets, byAsset]);
  const available = useMemo(() => Object.fromEntries(Object.values(byAsset).map((b) => [b.asset, BigInt(b.available)])), [byAsset]);

  const fetchHistory = useCallback(async (cursor: string | undefined) => {
    const page = await api.walletHistory({ cursor, limit: 25 });
    return { items: page.items, nextCursor: page.nextCursor };
  }, []);
  const history = usePaged<WalletHistoryItem>(fetchHistory, true, String(version));

  const rows: BalanceDto[] = useMemo(() => assets.map((asset) => byAsset[asset] ?? { asset, available: '0', locked: '0' }), [assets, byAsset]);

  return (
    <main className="mx-auto max-w-4xl space-y-8 p-4">
      <header className="flex flex-wrap items-center justify-between gap-3 pt-4">
        <div><h1 className="text-2xl font-semibold">Wallet</h1><p className="text-sm text-muted">Your balances and money movements.</p></div>
        <div className="flex gap-2">
          <Button onClick={() => setDialog('deposit')} disabled={assets.length === 0}>Deposit</Button>
          <Button variant="secondary" onClick={() => setDialog('withdraw')} disabled={assets.length === 0}>Withdraw</Button>
        </div>
      </header>

      <section aria-label="Balances" className="rounded-lg border border-border bg-surface">
        <h2 className="px-3 pt-3 text-sm font-medium">Balances</h2>
        <Table
          caption="Balances"
          rows={rows}
          rowKey={(row) => row.asset}
          loading={status === 'loading' || status === 'idle'}
          error={error}
          onRetry={() => void load()}
          empty="No assets yet."
          columns={[
            { key: 'asset', header: 'Asset', cell: (row) => row.asset },
            { key: 'available', header: 'Available', align: 'right', cell: (row) => formatAmount(row.available) },
            { key: 'locked', header: 'In orders and withdrawals', align: 'right', cell: (row) => formatAmount(row.locked) },
            { key: 'total', header: 'Total', align: 'right', cell: (row) => formatAmount((BigInt(row.available) + BigInt(row.locked)).toString()) },
          ]}
        />
      </section>

      <section aria-label="History" className="rounded-lg border border-border bg-surface">
        <h2 className="px-3 pt-3 text-sm font-medium">Deposits and withdrawals</h2>
        <Table
          caption="Deposits and withdrawals"
          rows={history.items}
          rowKey={(item) => `${item.type}:${item.id}`}
          loading={history.status === 'loading' || history.status === 'idle'}
          error={history.error}
          onRetry={() => void history.load(false)}
          empty="No deposits or withdrawals yet."
          columns={[
            { key: 'time', header: 'Time', cell: (item) => <span className="text-muted">{when(item.createdAt)}</span> },
            { key: 'type', header: 'Type', cell: (item) => (item.type === 'DEPOSIT' ? 'Deposit' : 'Withdrawal') },
            { key: 'asset', header: 'Asset', cell: (item) => item.asset },
            { key: 'amount', header: 'Amount', align: 'right', cell: (item) => formatAmount(item.amount) },
            { key: 'status', header: 'Status', cell: (item) => <span className="text-muted">{item.status.toLowerCase()}</span> },
          ]}
        />
        {history.hasMore && <div className="p-2 text-center"><Button variant="secondary" loading={history.status === 'loading'} onClick={() => void history.load(true)}>Load more</Button></div>}
      </section>

      <MoveFundsModal kind={dialog} assets={assets} available={available} onClose={() => setDialog(null)} onDone={() => { void load(); setVersion((v) => v + 1); }} />
    </main>
  );
}
