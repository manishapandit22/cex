'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { toast } from '@/components/ui/toast';
import { api } from '@/lib/client';
import { formatAmount } from '@/lib/format';
import { describeError } from '@/lib/messages';
import { checkMove, type MoveKind } from '@/lib/wallet-form';

interface Props {
  kind: MoveKind | null;
  assets: string[];
  available: Record<string, bigint>;
  onClose(): void;
  /** Called after the server accepted the request, so the page can read balances and history again. */
  onDone(): void;
}

/** The deposit and withdraw dialogs: asset, amount, validation, and the server's own message if it refuses. */
export function MoveFundsModal({ kind, assets, available, onClose, onDone }: Props) {
  const [asset, setAsset] = useState('');
  const [amount, setAmount] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (kind) { setAsset(assets[0] ?? ''); setAmount(''); setTouched(false); setServerError(null); }
  }, [kind]);

  if (!kind) return null;
  const have = available[asset] ?? 0n;
  const check = checkMove(kind, amount, asset, have);
  const title = kind === 'deposit' ? 'Deposit' : 'Withdraw';

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setTouched(true);
    setServerError(null);
    if (check.error !== null || check.amount === undefined || !kind) return;
    setBusy(true);
    try {
      const call = kind === 'deposit' ? api.deposit : api.withdraw;
      const response = await call.call(api, asset, check.amount.toString());
      const pending = response.status === 'PENDING' && kind === 'deposit';
      toast.success(kind === 'deposit'
        ? (pending ? 'Deposit sent. It will show in your balance shortly.' : `Deposited ${amount.trim()} ${asset}.`)
        : 'Withdrawal requested. It is waiting for approval.');
      onDone();
      onClose();
    } catch (error) {
      setServerError(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`${title} funds`} onClose={onClose}>
      <form onSubmit={(event) => void submit(event)} noValidate className="space-y-4">
        <div className="space-y-1">
          <label htmlFor="move-asset" className="block text-xs text-muted">Asset</label>
          <select id="move-asset" value={asset} onChange={(event) => setAsset(event.target.value)} className="h-9 w-full rounded border border-border bg-surface-2 px-3 text-sm">
            {assets.map((symbol) => <option key={symbol} value={symbol}>{symbol}</option>)}
          </select>
        </div>
        <Input label="Amount" inputMode="decimal" autoComplete="off" value={amount} onChange={(event) => setAmount(event.target.value)} suffix={asset}
          error={touched ? check.error ?? undefined : undefined} />
        {kind === 'withdraw' && (
          <p className="text-xs text-muted">Available: <span className="tabular">{formatAmount(have)} {asset}</span>. Withdrawals are approved by an administrator.</p>
        )}
        {kind === 'deposit' && <p className="text-xs text-muted">This is a simulated deposit for the test exchange; there are daily limits.</p>}
        {serverError && <p role="alert" className="rounded border border-down/50 bg-down/10 p-2 text-sm text-down">{serverError}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={busy}>{title}</Button>
        </div>
      </form>
    </Modal>
  );
}
