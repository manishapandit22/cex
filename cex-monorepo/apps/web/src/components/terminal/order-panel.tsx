'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { MarketDto } from '@cex/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs } from '@/components/ui/tabs';
import { toast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api';
import { api } from '@/lib/client';
import { formatAmount, toInputText, parseInputToScaled } from '@/lib/format';
import { describeError } from '@/lib/messages';
import { percentAmount, toggleFlag, validateOrder, type MarketRules, type OrderInput, type Percent } from '@/lib/order-form';
import { cn } from '@/lib/cn';
import { useBalances } from '@/stores/balances';
import { useOrders } from '@/stores/orders';

const PERCENTS: Percent[] = [25, 50, 75, 100];
const blank = { price: '', quantity: '', quoteQuantity: '' };

/** A new id for each order the person means to place. Kept across retries of the same attempt so a repeat cannot double-order. */
const newClientId = (): string => `web-${crypto.randomUUID()}`;

export interface PriceFill { price: string; nonce: number; }

/**
 * Buy/Sell, Limit/Market, flags, a percent slider, live validation and submit. The engine has the last word; the
 * checks here (tick, lot, minimum value, balance) save a round trip and say what is wrong in plain words.
 */
export function OrderPanel({ market, fill }: { market: MarketDto; fill: PriceFill | null }) {
  const byAsset = useBalances((state) => state.byAsset);
  const loadBalances = useBalances((state) => state.load);
  const loadOrders = useOrders((state) => state.load);
  const [side, setSide] = useState<'BUY' | 'SELL'>('BUY');
  const [type, setType] = useState<'LIMIT' | 'MARKET'>('LIMIT');
  const [fields, setFields] = useState(blank);
  const [flags, setFlags] = useState({ postOnly: false, ioc: false });
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  // Set while an attempt's outcome is unknown (timeout, network error): the retry reuses it.
  const pendingId = useRef<string | null>(null);

  const rules: MarketRules = useMemo(() => ({
    symbol: market.symbol, baseAsset: market.baseAsset, quoteAsset: market.quoteAsset, tickSize: BigInt(market.tickSize),
    lotSize: BigInt(market.lotSize), minNotional: BigInt(market.minNotional), status: market.status,
  }), [market]);
  const available = useMemo(() => ({
    base: BigInt(byAsset[market.baseAsset]?.available ?? '0'), quote: BigInt(byAsset[market.quoteAsset]?.available ?? '0'),
  }), [byAsset, market.baseAsset, market.quoteAsset]);

  const input: OrderInput = { side, type, ...fields, ...flags };
  const checked = validateOrder(input, rules, available); // cheap, so it is simply recomputed on every render
  const marketBuy = type === 'MARKET' && side === 'BUY';
  const halted = market.status !== 'ACTIVE';

  // Clicking a price in the order book fills the price box.
  useEffect(() => {
    if (!fill) return;
    setType('LIMIT');
    setFields((current) => ({ ...current, price: toInputText(BigInt(fill.price)) }));
  }, [fill]);

  const edit = (field: keyof typeof blank) => (event: React.ChangeEvent<HTMLInputElement>): void => {
    setFields((current) => ({ ...current, [field]: event.target.value }));
    pendingId.current = null; // a changed order is a new order
  };

  function slide(pct: Percent): void {
    const price = parseInputToScaled(fields.price);
    const amount = percentAmount(pct, side, type, available, rules, price);
    if (amount === null) { toast.info('Enter a price first, then pick a share of your balance.'); return; }
    setFields((current) => ({ ...current, [marketBuy ? 'quoteQuantity' : 'quantity']: toInputText(amount) }));
    pendingId.current = null;
  }

  async function submit(): Promise<void> {
    setTouched(true);
    if (!checked.request || busy) return;
    const clientOrderId = pendingId.current ?? newClientId();
    pendingId.current = clientOrderId;
    setBusy(true);
    try {
      const response = await api.placeOrder({ ...checked.request, clientOrderId } as never);
      pendingId.current = null;
      setFields(blank);
      setTouched(false);
      if (response.status === 'PENDING') toast.info('Order sent. The exchange is busy; it will appear shortly.');
      else if (response.status === 'FILLED') toast.success('Order filled.');
      else toast.success(response.status === 'PARTIALLY_FILLED' ? 'Order partly filled; the rest is open.' : 'Order placed.');
      void loadBalances();
      void loadOrders();
    } catch (error) {
      // A definite answer from the server ends the attempt. No answer (network, 5xx, busy) leaves it open for a safe retry.
      const definite = error instanceof ApiError && error.status < 500 && error.code !== 'ENGINE_BUSY';
      if (definite) pendingId.current = null;
      toast.error(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  const shown = touched ? checked.errors : {};
  const quoteName = market.quoteAsset;
  return (
    <section aria-label="Place order" className="space-y-3 p-3">
      <Tabs<'BUY' | 'SELL'> label="Side" value={side} onChange={(next) => { setSide(next); pendingId.current = null; }} items={[{ id: 'BUY', label: 'Buy' }, { id: 'SELL', label: 'Sell' }]} />
      <div role="group" aria-label="Order type" className="flex gap-1 text-xs">
        {(['LIMIT', 'MARKET'] as const).map((value) => (
          <button key={value} type="button" aria-pressed={type === value} onClick={() => { setType(value); pendingId.current = null; }}
            className={cn('rounded px-3 py-1', type === value ? 'bg-surface-2 text-text' : 'text-muted hover:text-text')}>
            {value === 'LIMIT' ? 'Limit' : 'Market'}
          </button>
        ))}
      </div>

      <form onSubmit={(event) => { event.preventDefault(); void submit(); }} noValidate className="space-y-3">
        {type === 'LIMIT' && <Input label="Price" inputMode="decimal" autoComplete="off" value={fields.price} onChange={edit('price')} error={shown.price} suffix={quoteName} />}
        {marketBuy
          ? <Input label="Amount to spend" inputMode="decimal" autoComplete="off" value={fields.quoteQuantity} onChange={edit('quoteQuantity')} error={shown.quoteQuantity} suffix={quoteName} />
          : <Input label="Quantity" inputMode="decimal" autoComplete="off" value={fields.quantity} onChange={edit('quantity')} error={shown.quantity} suffix={market.baseAsset} />}

        <div role="group" aria-label="Share of balance" className="grid grid-cols-4 gap-1">
          {PERCENTS.map((pct) => <button key={pct} type="button" onClick={() => slide(pct)} className="rounded bg-surface-2 py-1 text-xs text-muted hover:text-text">{pct}%</button>)}
        </div>

        {type === 'LIMIT' && (
          <div className="flex gap-4 text-xs text-muted">
            <label className="flex items-center gap-1.5"><input type="checkbox" checked={flags.postOnly} onChange={(e) => setFlags((f) => toggleFlag(f, 'postOnly', e.target.checked))} />Post-only</label>
            <label className="flex items-center gap-1.5"><input type="checkbox" checked={flags.ioc} onChange={(e) => setFlags((f) => toggleFlag(f, 'ioc', e.target.checked))} />IOC</label>
          </div>
        )}

        <dl className="space-y-0.5 text-xs text-muted">
          <div className="flex justify-between"><dt>Available</dt><dd className="tabular" data-testid="available">{side === 'BUY' ? `${formatAmount(available.quote)} ${quoteName}` : `${formatAmount(available.base)} ${market.baseAsset}`}</dd></div>
          {checked.total !== undefined && <div className="flex justify-between"><dt>Total</dt><dd className="tabular">{formatAmount(checked.total)} {quoteName}</dd></div>}
        </dl>

        {(touched || halted) && (checked.errors.form) && <p role="alert" className="text-xs text-down">{checked.errors.form}</p>}
        <Button type="submit" variant={side === 'BUY' ? 'buy' : 'sell'} loading={busy} disabled={halted} className="w-full">
          {side === 'BUY' ? `Buy ${market.baseAsset}` : `Sell ${market.baseAsset}`}
        </Button>
      </form>
    </section>
  );
}
