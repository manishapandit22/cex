'use client';

import { useEffect } from 'react';
import { Table } from '@/components/ui/table';
import { formatAmount } from '@/lib/format';
import { useBalances } from '@/stores/balances';

/** Placeholder for the terminal (Phase 16). It shows real balances so the session and API client are visibly working. */
export default function TradePage() {
  const { byAsset, status, error, load } = useBalances();
  useEffect(() => { void load(); }, [load]);
  return (
    <main className="mx-auto max-w-3xl space-y-4 p-4">
      <h1 className="text-xl font-semibold">Trade</h1>
      <p className="text-sm text-muted">The trading terminal arrives in the next phase. Your balances:</p>
      <Table
        caption="Balances"
        rows={Object.values(byAsset)}
        rowKey={(row) => row.asset}
        loading={status === 'loading'}
        error={error}
        onRetry={() => void load()}
        empty="No balances yet."
        columns={[
          { key: 'asset', header: 'Asset', cell: (row) => row.asset },
          { key: 'available', header: 'Available', align: 'right', cell: (row) => formatAmount(row.available) },
          { key: 'locked', header: 'Locked', align: 'right', cell: (row) => formatAmount(row.locked) },
        ]}
      />
    </main>
  );
}
