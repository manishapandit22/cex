'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { MarketDto } from '@cex/types';
import { AuthGuard } from '@/components/auth-guard';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Table } from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import type { AdminWithdrawal, AuditEntry } from '@/lib/api';
import { api } from '@/lib/client';
import { checkFeeBps, formatBps } from '@/lib/admin-form';
import { formatAmount } from '@/lib/format';
import { describeError } from '@/lib/messages';
import { useMarket } from '@/stores/market';

const when = (iso: string): string => new Date(iso).toLocaleString([], { hour12: false });

/** Loads something on mount and on demand, keeping its own loading and error state. */
function useLoad<T>(fetcher: () => Promise<T>, initial: T) {
  const [state, setState] = useState<{ data: T; status: 'loading' | 'ready' | 'error'; error: string | null }>({ data: initial, status: 'loading', error: null });
  const reload = useCallback(async () => {
    setState((s) => ({ ...s, status: 'loading', error: null }));
    try {
      setState({ data: await fetcher(), status: 'ready', error: null });
    } catch (error) {
      setState((s) => ({ ...s, status: 'error', error: describeError(error) }));
    }
  }, [fetcher]);
  useEffect(() => { void reload(); }, [reload]);
  return { ...state, reload };
}

function EditFees({ market, onClose, onSaved }: { market: MarketDto | null; onClose(): void; onSaved(): void }) {
  const [maker, setMaker] = useState('');
  const [taker, setTaker] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  useEffect(() => {
    if (market) { setMaker(String(market.makerFeeBps)); setTaker(String(market.takerFeeBps)); setTouched(false); setServerError(null); }
  }, [market]);
  if (!market) return null;
  const makerCheck = checkFeeBps(maker, 'maker');
  const takerCheck = checkFeeBps(taker, 'taker');

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    setTouched(true);
    if (!market || makerCheck.error !== null || takerCheck.error !== null) return;
    setBusy(true);
    try {
      const result = await api.updateMarketFees(market.symbol, { makerFeeBps: makerCheck.value, takerFeeBps: takerCheck.value });
      toast.success(result.pending ? 'Fees saved. The engine is busy and will apply them shortly.' : 'Fees updated.');
      onSaved();
      onClose();
    } catch (error) {
      setServerError(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`Fees for ${market.symbol.replace('_', '/')}`} onClose={onClose}>
      <form onSubmit={(event) => void save(event)} noValidate className="space-y-4">
        <Input label="Maker fee (basis points)" inputMode="numeric" value={maker} onChange={(e) => setMaker(e.target.value)} error={touched ? makerCheck.error ?? undefined : undefined} />
        <Input label="Taker fee (basis points)" inputMode="numeric" value={taker} onChange={(e) => setTaker(e.target.value)} error={touched ? takerCheck.error ?? undefined : undefined} />
        <p className="text-xs text-muted">100 basis points is 1%. The change applies to trades from now on.</p>
        {serverError && <p role="alert" className="rounded border border-down/50 bg-down/10 p-2 text-sm text-down">{serverError}</p>}
        <div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>Cancel</Button><Button type="submit" loading={busy}>Save</Button></div>
      </form>
    </Modal>
  );
}

function AdminConsole() {
  const markets = useMarket((state) => state.markets);
  const marketStatus = useMarket((state) => state.status);
  const marketError = useMarket((state) => state.error);
  const loadMarkets = useMarket((state) => state.load);
  const [editing, setEditing] = useState<MarketDto | null>(null);
  const [acting, setActing] = useState<ReadonlySet<string>>(new Set());

  const fetchQueue = useCallback(async () => (await api.adminWithdrawals('PENDING')).withdrawals, []);
  const fetchFees = useCallback(async () => (await api.adminFees()).fees, []);
  const fetchAudit = useCallback(async () => (await api.adminAudit(50)).entries, []);
  const queue = useLoad<AdminWithdrawal[]>(fetchQueue, []);
  const fees = useLoad<Array<{ asset: string; total: string }>>(fetchFees, []);
  const audit = useLoad<AuditEntry[]>(fetchAudit, []);
  useEffect(() => { void loadMarkets(); }, [loadMarkets]);

  /** Runs one admin action, with its row disabled meanwhile, and refreshes what it changes. */
  async function act(id: string, run: () => Promise<{ pending: boolean }>, done: string, refresh: Array<() => Promise<void>>): Promise<void> {
    setActing((current) => new Set(current).add(id));
    try {
      const result = await run();
      toast.success(result.pending ? 'Sent. The engine is busy and will apply it shortly.' : done);
    } catch (error) {
      toast.error(describeError(error));
    } finally {
      setActing((current) => { const next = new Set(current); next.delete(id); return next; });
      await Promise.all(refresh.map((fn) => fn()));
    }
  }

  return (
    <main className="mx-auto max-w-5xl space-y-8 p-4">
      <header className="pt-4"><h1 className="text-2xl font-semibold">Admin</h1><p className="text-sm text-muted">Markets, withdrawals and what has been done.</p></header>

      <section aria-label="Markets" className="rounded-lg border border-border bg-surface">
        <h2 className="px-3 pt-3 text-sm font-medium">Markets</h2>
        <Table
          caption="Markets"
          rows={markets}
          rowKey={(m) => m.symbol}
          loading={marketStatus === 'loading' || marketStatus === 'idle'}
          error={marketStatus === 'error' ? marketError : null}
          onRetry={() => void loadMarkets()}
          empty="No markets yet."
          columns={[
            { key: 'symbol', header: 'Market', cell: (m) => m.symbol.replace('_', '/') },
            { key: 'status', header: 'Status', cell: (m) => <span className={m.status === 'ACTIVE' ? 'text-up' : 'text-down'}>{m.status === 'ACTIVE' ? 'Active' : m.status === 'HALTED' ? 'Halted' : 'Delisted'}</span> },
            { key: 'maker', header: 'Maker fee', align: 'right', cell: (m) => formatBps(m.makerFeeBps) },
            { key: 'taker', header: 'Taker fee', align: 'right', cell: (m) => formatBps(m.takerFeeBps) },
            {
              key: 'actions', header: <span className="sr-only">Actions</span>, align: 'right',
              cell: (m) => (
                <span className="inline-flex gap-1">
                  <Button variant="ghost" className="h-7 px-2 text-xs" onClick={() => setEditing(m)} aria-label={`Edit fees for ${m.symbol}`}>Edit fees</Button>
                  <Button variant="secondary" className="h-7 px-2 text-xs" loading={acting.has(m.symbol)}
                    onClick={() => void act(m.symbol, () => api.setMarketStatus(m.symbol, m.status === 'ACTIVE' ? 'halt' : 'resume'), m.status === 'ACTIVE' ? 'Market halted.' : 'Market resumed.', [loadMarkets, audit.reload])}
                    aria-label={`${m.status === 'ACTIVE' ? 'Halt' : 'Resume'} ${m.symbol}`}>
                    {m.status === 'ACTIVE' ? 'Halt' : 'Resume'}
                  </Button>
                </span>
              ),
            },
          ]}
        />
      </section>

      <section aria-label="Pending withdrawals" className="rounded-lg border border-border bg-surface">
        <h2 className="px-3 pt-3 text-sm font-medium">Pending withdrawals</h2>
        <Table
          caption="Pending withdrawals"
          rows={queue.data}
          rowKey={(w) => w.id}
          loading={queue.status === 'loading'}
          error={queue.error}
          onRetry={() => void queue.reload()}
          empty="Nothing waiting for approval."
          columns={[
            { key: 'time', header: 'Requested', cell: (w) => <span className="text-muted">{when(w.createdAt)}</span> },
            { key: 'user', header: 'User', cell: (w) => w.email ?? w.userId },
            { key: 'asset', header: 'Asset', cell: (w) => w.asset },
            { key: 'amount', header: 'Amount', align: 'right', cell: (w) => formatAmount(w.amount) },
            {
              key: 'actions', header: <span className="sr-only">Actions</span>, align: 'right',
              cell: (w) => (
                <span className="inline-flex gap-1">
                  <Button variant="buy" className="h-7 px-2 text-xs" loading={acting.has(w.id)} aria-label={`Approve withdrawal of ${formatAmount(w.amount)} ${w.asset}`}
                    onClick={() => void act(w.id, () => api.decideWithdrawal(w.id, 'approve'), 'Withdrawal approved.', [queue.reload, audit.reload, fees.reload])}>Approve</Button>
                  <Button variant="sell" className="h-7 px-2 text-xs" loading={acting.has(w.id)} aria-label={`Reject withdrawal of ${formatAmount(w.amount)} ${w.asset}`}
                    onClick={() => void act(w.id, () => api.decideWithdrawal(w.id, 'reject'), 'Withdrawal rejected; the funds are back with the user.', [queue.reload, audit.reload])}>Reject</Button>
                </span>
              ),
            },
          ]}
        />
      </section>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <section aria-label="Fee revenue" className="rounded-lg border border-border bg-surface">
          <h2 className="px-3 pt-3 text-sm font-medium">Fee revenue</h2>
          <Table caption="Fee revenue" rows={fees.data} rowKey={(f) => f.asset} loading={fees.status === 'loading'} error={fees.error} onRetry={() => void fees.reload()} empty="No fees collected yet."
            columns={[{ key: 'asset', header: 'Asset', cell: (f) => f.asset }, { key: 'total', header: 'Collected', align: 'right', cell: (f) => formatAmount(f.total) }]} />
        </section>

        <section aria-label="Audit log" className="rounded-lg border border-border bg-surface">
          <h2 className="px-3 pt-3 text-sm font-medium">Recent activity</h2>
          <Table caption="Audit log" rows={audit.data} rowKey={(e) => e.id} loading={audit.status === 'loading'} error={audit.error} onRetry={() => void audit.reload()} empty="No admin actions yet."
            columns={[
              { key: 'time', header: 'Time', cell: (e) => <span className="text-muted">{when(e.createdAt)}</span> },
              { key: 'action', header: 'Action', cell: (e) => e.action.replace(/^ADMIN_/, '').replace(/_/g, ' ').toLowerCase() },
              { key: 'actor', header: 'By', cell: (e) => <span className="font-mono text-xs">{e.actorId?.slice(0, 8) ?? 'system'}</span> },
              { key: 'detail', header: 'Detail', cell: (e) => <span className="text-xs text-muted">{summarise(e.meta)}</span> },
            ]} />
        </section>
      </div>

      <EditFees market={editing} onClose={() => setEditing(null)} onSaved={() => void Promise.all([loadMarkets(), audit.reload()])} />
    </main>
  );
}

/** The part of an audit entry's before/after that a person wants to see at a glance. */
function summarise(meta: Record<string, unknown>): string {
  const target = typeof meta.symbol === 'string' ? meta.symbol : typeof meta.withdrawalId === 'string' ? `withdrawal ${meta.withdrawalId.slice(0, 8)}` : '';
  const change = meta.before && meta.after ? `${JSON.stringify(meta.before)} → ${JSON.stringify(meta.after)}` : '';
  return [target, change].filter(Boolean).join(' · ');
}

export default function AdminPage() {
  return <AuthGuard role="ADMIN"><AdminConsole /></AuthGuard>;
}
