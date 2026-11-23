import { describe, expect, it } from 'vitest';
import { amt, Harness, ofType, SYMBOL, types } from '../test-utils/harness.js';
import { checkInvariants, DEFAULT_FEE_ACCOUNT, Ledger } from './index.js';

function setup(overrides: Record<string, string | boolean> = {}): { h: Harness; ledger: Ledger } {
  const ledger = new Ledger();
  const h = new Harness({ balances: ledger }, false);
  h.configure(overrides);
  return { h, ledger };
}

const deposit = (h: Harness, user: string, asset: string, amount: string, commandId?: string) =>
  h.send('DEPOSIT', { asset, amount: amt(amount) }, user, commandId);

const bal = (ledger: Ledger, user: string, asset: string) => {
  const { available, locked } = ledger.get(user, asset);
  return { available: available.toString(), locked: locked.toString() };
};
const pair = (available: string, locked = '0') => ({ available: amt(available), locked: amt(locked) });

describe('Section 5.3 worked example', () => {
  it('matches every number in the spec', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'SOL', '100');
    deposit(h, 'bob', 'USDT', '5000');

    h.limit('alice', 'a1', 'SELL', '142.50', '10');
    expect(bal(ledger, 'alice', 'SOL')).toEqual(pair('90', '10'));

    // Bob locks 10 x 143.00 = 1,430.00 USDT.
    const events = h.limit('bob', 'b1', 'BUY', '143.00', '10');
    expect(types(events)).toContain('TRADE');
    expect(ofType(events, 'TRADE')[0]!.data).toMatchObject({ price: amt('142.50'), quantity: amt('10'), quoteAmount: amt('1425') });

    // Bob: paid 1,425, refund 5.00, receives 9.99 SOL.
    expect(bal(ledger, 'bob', 'USDT')).toEqual(pair('3575'));
    expect(bal(ledger, 'bob', 'SOL')).toEqual(pair('9.99'));
    // Alice: locked SOL gone, receives 1,423.86 USDT.
    expect(bal(ledger, 'alice', 'SOL')).toEqual(pair('90'));
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('1423.86'));
    // Fee account: +0.01 SOL and +1.14 USDT.
    expect(bal(ledger, DEFAULT_FEE_ACCOUNT, 'SOL')).toEqual(pair('0.01'));
    expect(bal(ledger, DEFAULT_FEE_ACCOUNT, 'USDT')).toEqual(pair('1.14'));
    checkInvariants(h.state);
  });

  it('reports the refund and the fee in the balance events', () => {
    const { h } = setup();
    deposit(h, 'alice', 'SOL', '100');
    deposit(h, 'bob', 'USDT', '5000');
    h.limit('alice', 'a1', 'SELL', '142.50', '10');
    const events = h.limit('bob', 'b1', 'BUY', '143.00', '10');

    const updates = ofType(events, 'BALANCE_UPDATED');
    const bobUsdt = updates.find((e) => e.data.userId === 'bob' && e.data.asset === 'USDT')!;
    expect(bobUsdt.data).toMatchObject({ available: amt('3575'), locked: '0' });
    expect(bobUsdt.data.entries).toEqual([{ delta: `-${amt('1425')}`, reason: 'TRADE', refId: 'a1:b1' }]);
    const bobSol = updates.find((e) => e.data.userId === 'bob' && e.data.asset === 'SOL')!;
    expect(bobSol.data.entries).toEqual([
      { delta: amt('10'), reason: 'TRADE', refId: 'a1:b1' },
      { delta: `-${amt('0.01')}`, reason: 'FEE', refId: 'a1:b1' },
    ]);
    // One event per touched (user, asset) and none for a pair that did not change.
    const keys = updates.map((e) => `${e.data.userId}/${e.data.asset}`);
    expect(new Set(keys).size).toBe(keys.length);
    // Balance events come before the depth deltas.
    const order = types(events);
    expect(order.lastIndexOf('BALANCE_UPDATED')).toBeLessThan(order.indexOf('DEPTH_DELTA'));
  });
});

describe('locking', () => {
  it('locks the quote for a limit buy and the base for a limit sell', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'USDT', '1000');
    deposit(h, 'bob', 'SOL', '5');
    h.limit('alice', 'a1', 'BUY', '100', '3');
    h.limit('bob', 'b1', 'SELL', '110', '2');
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('700', '300'));
    expect(bal(ledger, 'bob', 'SOL')).toEqual(pair('3', '2'));
    checkInvariants(h.state);
  });

  it('rejects an order the user cannot afford and touches nothing', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'USDT', '100');
    const events = h.limit('alice', 'a1', 'BUY', '100', '2');
    expect(types(events)).toEqual(['ORDER_REJECTED']);
    expect(events[0]!.data.rejectCode).toBe('INSUFFICIENT_FUNDS');
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('100'));
    expect(h.book().size).toBe(0);
  });

  it('refunds a buy at 150 matched at 140 by 10 per unit', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'SOL', '10');
    deposit(h, 'bob', 'USDT', '1000');
    h.limit('alice', 'a1', 'SELL', '140', '3');
    h.limit('bob', 'b1', 'BUY', '150', '3');
    // Locked 450, paid 420, refund 30.
    expect(bal(ledger, 'bob', 'USDT')).toEqual(pair('580'));
    checkInvariants(h.state);
  });

  it('keeps the refund exact across several partial fills', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'SOL', '10');
    deposit(h, 'carol', 'SOL', '10');
    deposit(h, 'bob', 'USDT', '2000');
    h.limit('alice', 'a1', 'SELL', '140', '2');
    h.limit('carol', 'c1', 'SELL', '141', '2');
    h.limit('bob', 'b1', 'BUY', '150', '6');
    // Pays 2x140 + 2x141 = 562; the rest (2 SOL at 150 = 300) stays locked while b1 rests.
    expect(bal(ledger, 'bob', 'USDT')).toEqual(pair('1138', '300'));
    h.cancel('bob', 'b1');
    expect(bal(ledger, 'bob', 'USDT')).toEqual(pair('1438'));
    checkInvariants(h.state);
  });

  it('releases exactly the remaining lock when a partly filled order is cancelled', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'USDT', '10000');
    deposit(h, 'bob', 'SOL', '10');
    h.limit('alice', 'a1', 'BUY', '100', '10');
    h.limit('bob', 'b1', 'SELL', '100', '4');
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('9000', '600'));
    const events = h.cancel('alice', 'a1');
    expect(types(events)).toEqual(['ORDER_CANCELLED', 'BALANCE_UPDATED', 'DEPTH_DELTA']);
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('9600'));
    expect(ledger.lockedFor('a1')).toBeUndefined();
    checkInvariants(h.state);
  });

  it('gives a market buy its unspent budget back', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'SOL', '1');
    deposit(h, 'bob', 'USDT', '1000');
    h.limit('alice', 'a1', 'SELL', '100', '1');
    h.marketBuy('bob', 'b1', '500');
    expect(bal(ledger, 'bob', 'USDT')).toEqual(pair('900'));
    expect(bal(ledger, 'bob', 'SOL').available).toBe(amt('0.999'));
    checkInvariants(h.state);
  });

  it('returns the lock of an IOC remainder, a post-only rejection and a self trade', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'USDT', '1000');
    deposit(h, 'bob', 'SOL', '5');
    h.limit('bob', 'b1', 'SELL', '100', '1');
    h.limit('alice', 'a1', 'BUY', '90', '1', { postOnly: true });
    h.limit('alice', 'a2', 'BUY', '100', '1', { postOnly: true }); // would cross, rejected
    h.limit('alice', 'a3', 'BUY', '99', '1', { ioc: true }); // no cross, cancelled
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('910', '90'));
    h.limit('bob', 'b2', 'BUY', '100', '1'); // bob has no USDT
    checkInvariants(h.state);
  });

  it('rounds the fee up so a tiny trade still pays at least one unit', () => {
    const { h, ledger } = setup({ tickSize: '1', lotSize: '1', minNotional: '0' });
    deposit(h, 'alice', 'SOL', '1');
    deposit(h, 'bob', 'USDT', '10');
    h.send('PLACE_ORDER', { orderId: 'a1', market: SYMBOL, side: 'SELL', type: 'LIMIT', price: amt('1'), quantity: '1' }, 'alice');
    h.send('PLACE_ORDER', { orderId: 'b1', market: SYMBOL, side: 'BUY', type: 'LIMIT', price: amt('1'), quantity: '1' }, 'bob');
    // 1 unit of SOL for 1 unit of USDT; each side pays a fee of 1 unit (rounded up from a fraction).
    expect(ledger.get(DEFAULT_FEE_ACCOUNT, 'SOL').available).toBe(1n);
    expect(ledger.get(DEFAULT_FEE_ACCOUNT, 'USDT').available).toBe(1n);
    expect(ledger.get('bob', 'SOL').available).toBe(0n);
    expect(ledger.get('alice', 'USDT').available).toBe(0n);
    checkInvariants(h.state);
  });
});

describe('deposits and withdrawals', () => {
  it('credits a deposit and reports it', () => {
    const { h, ledger } = setup();
    const events = deposit(h, 'alice', 'USDT', '250', 'dep-0');
    expect(types(events)).toEqual(['BALANCE_UPDATED']);
    expect(events[0]!.data).toMatchObject({ userId: 'alice', asset: 'USDT', available: amt('250'), locked: '0' });
    expect(events[0]!.data.entries).toEqual([{ delta: amt('250'), reason: 'DEPOSIT', refId: 'dep-0' }]);
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('250'));
  });

  it('credits a repeated deposit command only once', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'USDT', '250', 'dep-1');
    const again = deposit(h, 'alice', 'USDT', '250', 'dep-1');
    expect(h.lastReplayed).toBe(true);
    expect(types(again)).toEqual(['BALANCE_UPDATED']);
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('250'));
  });

  it('rejects malformed deposits', () => {
    const { h } = setup();
    for (const payload of [{ asset: 'USDT', amount: '0' }, { asset: 'USDT', amount: '-5' }, { asset: 'USDT' }, { amount: '5' }]) {
      const events = h.send('DEPOSIT', payload, 'alice');
      expect(types(events)).toEqual(['COMMAND_REJECTED']);
      expect(events[0]!.data.rejectCode).toBe('INVALID_PAYLOAD');
    }
    expect(types(h.send('DEPOSIT', { asset: 'USDT', amount: '5' }))).toEqual(['COMMAND_REJECTED']);
  });

  it('moves a withdrawal request into locked, then completes it', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'USDT', '100');
    h.send('WITHDRAW_REQUEST', { withdrawalId: 'w1', asset: 'USDT', amount: amt('40') }, 'alice');
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('60', '40'));
    checkInvariants(h.state);
    const events = h.send('WITHDRAW_COMPLETE', { withdrawalId: 'w1' });
    expect(events[0]!.data.entries).toEqual([{ delta: `-${amt('40')}`, reason: 'WITHDRAWAL', refId: 'w1' }]);
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('60'));
    checkInvariants(h.state);
  });

  it('unlocks the funds when a withdrawal is rejected', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'USDT', '100');
    h.send('WITHDRAW_REQUEST', { withdrawalId: 'w1', asset: 'USDT', amount: amt('40') }, 'alice');
    h.send('WITHDRAW_REJECT', { withdrawalId: 'w1' });
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('100'));
    checkInvariants(h.state);
  });

  it('rejects an unaffordable, duplicate or unknown withdrawal', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'USDT', '100');
    const code = (events: ReturnType<Harness['send']>) => events[0]!.data.rejectCode;
    expect(code(h.send('WITHDRAW_REQUEST', { withdrawalId: 'w1', asset: 'USDT', amount: amt('101') }, 'alice'))).toBe('INSUFFICIENT_FUNDS');
    h.send('WITHDRAW_REQUEST', { withdrawalId: 'w2', asset: 'USDT', amount: amt('10') }, 'alice');
    expect(code(h.send('WITHDRAW_REQUEST', { withdrawalId: 'w2', asset: 'USDT', amount: amt('10') }, 'alice'))).toBe('DUPLICATE_WITHDRAWAL');
    expect(code(h.send('WITHDRAW_COMPLETE', { withdrawalId: 'nope' }))).toBe('UNKNOWN_WITHDRAWAL');
    expect(code(h.send('WITHDRAW_REJECT', { withdrawalId: 'nope' }))).toBe('UNKNOWN_WITHDRAWAL');
    expect(bal(ledger, 'alice', 'USDT')).toEqual(pair('90', '10'));
  });

  it('cannot spend money that a withdrawal has locked', () => {
    const { h } = setup();
    deposit(h, 'alice', 'USDT', '100');
    h.send('WITHDRAW_REQUEST', { withdrawalId: 'w1', asset: 'USDT', amount: amt('80') }, 'alice');
    const events = h.limit('alice', 'a1', 'BUY', '10', '5');
    expect(events[0]!.data.rejectCode).toBe('INSUFFICIENT_FUNDS');
  });
});

describe('ledger safety', () => {
  it('refuses any operation that would make a balance negative', () => {
    const ledger = new Ledger();
    ledger.deposit('alice', 'USDT', 10n, 'd');
    expect(() => ledger.debit('alice', 'USDT', 11n, 'TRADE', 'x')).toThrow(/negative/);
    expect(() => ledger.lock('alice', 'USDT', 11n)).toThrow(/negative/);
    expect(() => ledger.unlock('alice', 'USDT', 1n)).toThrow(/negative/);
    expect(() => ledger.consumeLock('alice', 'USDT', 1n, 'TRADE', 'x')).toThrow(/negative/);
    expect(() => ledger.credit('alice', 'USDT', -1n, 'TRADE', 'x')).toThrow(/negative/);
    expect(ledger.get('alice', 'USDT')).toEqual({ available: 10n, locked: 0n });
  });

  it('detects money that appeared from nowhere', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'USDT', '10');
    checkInvariants(h.state);
    ledger.credit('alice', 'USDT', 1n, 'TRADE', 'forged');
    expect(() => checkInvariants(h.state)).toThrow(/Conservation/);
  });

  it('detects a lock that no open order accounts for', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'USDT', '10');
    ledger.lock('alice', 'USDT', 1n);
    expect(() => checkInvariants(h.state)).toThrow(/Locked/);
  });

  it('restores from a snapshot with identical balances and locks', () => {
    const { h, ledger } = setup();
    deposit(h, 'alice', 'SOL', '10');
    deposit(h, 'bob', 'USDT', '1000');
    h.limit('alice', 'a1', 'SELL', '100', '4');
    h.limit('bob', 'b1', 'BUY', '100', '1');
    h.send('WITHDRAW_REQUEST', { withdrawalId: 'w1', asset: 'USDT', amount: amt('10') }, 'bob');
    const copy = Ledger.restore(JSON.parse(JSON.stringify(ledger.snapshot())));
    expect(JSON.stringify(copy.snapshot())).toBe(JSON.stringify(ledger.snapshot()));
    copy.checkConservation();
    copy.checkLocks(['a1']);
    expect(copy.completeWithdrawal('w1')).toBe('OK');
  });
});
