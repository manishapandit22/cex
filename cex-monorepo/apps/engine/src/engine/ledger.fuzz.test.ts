import { describe, expect, it } from 'vitest';
import type { Command } from '@cex/types';
import { amt, createRng, Harness, SYMBOL } from '../test-utils/harness.js';
import { checkInvariants, Ledger } from './index.js';

const SCALE = 10n ** 8n;
const TICK = 1_000_000n; // 0.01
const LOT = 100_000n; // 0.001
const USERS = ['u0', 'u1', 'u2', 'u3', 'u4'];

/** Seeded stream of deposits, withdrawals, orders and cancels over one market. */
function createGenerator(seed: number) {
  const rng = createRng(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(rng() * items.length)]!;
  const placed: Array<{ id: string; user: string }> = [];
  const pending: string[] = [];
  let counter = 0;

  return function next(h: Harness): Command {
    counter += 1;
    const roll = rng();
    const user = pick(USERS);
    const id = `o${counter}`;
    const price = (99_90n + BigInt(Math.floor(rng() * 21))) * TICK;
    const quantity = BigInt(1000 + Math.floor(rng() * 4000)) * LOT;

    if (roll < 0.5) {
      const flags = rng();
      placed.push({ id, user });
      return h.command('PLACE_ORDER', {
        orderId: id, market: SYMBOL, side: rng() < 0.5 ? 'BUY' : 'SELL', type: 'LIMIT',
        price: price.toString(), quantity: quantity.toString(),
        ...(flags < 0.1 ? { ioc: true } : flags < 0.2 ? { postOnly: true } : {}),
      }, user);
    }
    if (roll < 0.58) {
      placed.push({ id, user });
      return h.command('PLACE_ORDER', {
        orderId: id, market: SYMBOL, side: 'BUY', type: 'MARKET', quoteQuantity: (BigInt(50 + Math.floor(rng() * 450)) * SCALE).toString(),
      }, user);
    }
    if (roll < 0.66) {
      placed.push({ id, user });
      return h.command('PLACE_ORDER', {
        orderId: id, market: SYMBOL, side: 'SELL', type: 'MARKET', quantity: quantity.toString(),
      }, user);
    }
    if (roll < 0.82 && placed.length > 0) {
      const target = pick(placed);
      return h.command('CANCEL_ORDER', { orderId: target.id, market: SYMBOL }, target.user);
    }
    if (roll < 0.9) {
      return h.command('DEPOSIT', { asset: rng() < 0.5 ? 'SOL' : 'USDT', amount: (BigInt(1 + Math.floor(rng() * 40)) * SCALE).toString() }, user);
    }
    if (roll < 0.95) {
      const withdrawalId = `w${counter}`;
      pending.push(withdrawalId);
      return h.command('WITHDRAW_REQUEST', {
        withdrawalId, asset: rng() < 0.5 ? 'SOL' : 'USDT', amount: (BigInt(1 + Math.floor(rng() * 300)) * SCALE).toString(),
      }, user);
    }
    if (pending.length > 0) {
      const withdrawalId = pending.splice(Math.floor(rng() * pending.length), 1)[0]!;
      return h.command(rng() < 0.6 ? 'WITHDRAW_COMPLETE' : 'WITHDRAW_REJECT', { withdrawalId });
    }
    return h.command('DEPOSIT', { asset: 'USDT', amount: amt('10') }, user);
  };
}

describe('ledger fuzz', () => {
  it('keeps conservation, non-negative balances and lock consistency over 100,000 random commands', () => {
    const ledger = new Ledger();
    const h = new Harness({ balances: ledger });
    const next = createGenerator(20260202);
    // Start with modest funds so that some orders are refused for lack of money.
    for (const user of USERS) {
      h.send('DEPOSIT', { asset: 'SOL', amount: amt('20') }, user);
      h.send('DEPOSIT', { asset: 'USDT', amount: amt('2000') }, user);
    }
    let trades = 0;
    let refused = 0;
    let balanceEvents = 0;
    for (let i = 0; i < 100_000; i += 1) {
      const events = h.run(next(h));
      for (const event of events) {
        if (event.type === 'TRADE') trades += 1;
        if (event.type === 'BALANCE_UPDATED') balanceEvents += 1;
        if (event.type === 'ORDER_REJECTED' && event.data.rejectCode === 'INSUFFICIENT_FUNDS') refused += 1;
      }
      ledger.checkConservation();
      if (i % 25 === 0) checkInvariants(h.state);
    }
    checkInvariants(h.state);
    expect(trades).toBeGreaterThan(5_000);
    expect(refused).toBeGreaterThan(0);
    expect(balanceEvents).toBeGreaterThan(trades);
  }, 180_000);

  it('produces identical events and balances when the same commands are replayed', () => {
    const run = () => {
      const ledger = new Ledger();
      const h = new Harness({ balances: ledger });
      const next = createGenerator(11);
      for (const user of USERS) {
        h.send('DEPOSIT', { asset: 'SOL', amount: amt('20') }, user);
        h.send('DEPOSIT', { asset: 'USDT', amount: amt('2000') }, user);
      }
      const events = [];
      for (let i = 0; i < 5000; i += 1) events.push(...h.run(next(h)));
      return { events: JSON.stringify(events), ledger: JSON.stringify(ledger.snapshot()) };
    };
    const first = run();
    const second = run();
    expect(second.events).toBe(first.events);
    expect(second.ledger).toBe(first.ledger);
  });

  it('runs the same with invariant assertions switched on', () => {
    const h = new Harness({ balances: new Ledger(), assertInvariants: true });
    const next = createGenerator(5);
    for (const user of USERS) {
      h.send('DEPOSIT', { asset: 'SOL', amount: amt('20') }, user);
      h.send('DEPOSIT', { asset: 'USDT', amount: amt('2000') }, user);
    }
    for (let i = 0; i < 3000; i += 1) h.run(next(h));
    expect(h.book().size).toBeGreaterThan(0);
  });
});
