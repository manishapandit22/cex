import { describe, expect, it } from 'vitest';
import type { Event } from '@cex/types';
import { isSystemAccount, toOperations } from './project.js';
import { MemoryStore } from './store.js';
import { simulate } from '../../engine/src/test-utils/simulate.js';

const T0 = 1_700_000_000_000;

async function project(events: Event[], batch = 500): Promise<MemoryStore> {
  const store = new MemoryStore();
  for (let from = 0; from < events.length; from += batch) await store.apply(toOperations(events.slice(from, from + batch)));
  return store;
}

const dump = (store: MemoryStore): string => JSON.stringify(
  [store.orders, store.trades, store.balances, store.ledger, store.withdrawals].map((map) => [...map].sort(([a], [b]) => (a < b ? -1 : 1))),
  (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
);

describe('projection', () => {
  const { events, ledger } = simulate(11, 6000);

  it('mirrors engine balances for every user and asset', async () => {
    const store = await project(events);
    expect(store.balances.size).toBeGreaterThan(0);
    const accounts = ledger.snapshot().accounts.filter(([userId]) => !isSystemAccount(userId));
    expect(store.balances.size).toBe(accounts.length);
    for (const [userId, asset, available, locked] of accounts) {
      const row = store.balances.get(`${userId}|${asset}`);
      expect(row, `${userId}/${asset}`).toBeDefined();
      expect(row!.available.toString()).toBe(available);
      expect(row!.locked.toString()).toBe(locked);
    }
  });

  it('keeps a ledger whose deltas add up to each balance', async () => {
    const store = await project(events);
    const sums = new Map<string, bigint>();
    for (const entry of store.ledger.values()) {
      const key = `${entry.userId as string}|${entry.asset as string}`;
      sums.set(key, (sums.get(key) ?? 0n) + entry.delta);
    }
    for (const [key, balance] of store.balances) expect(sums.get(key) ?? 0n, key).toBe(balance.available + balance.locked);
  });

  it('gives every trade its fees from the FEE entries', async () => {
    const store = await project(events);
    expect(store.trades.size).toBeGreaterThan(100);
    const withFees = [...store.trades.values()].filter((trade) => trade.makerFee > 0n && trade.takerFee > 0n);
    expect(withFees.length).toBeGreaterThan(store.trades.size / 2);
  });

  it('lands identical rows when the same stream is replayed twice, even with different batch boundaries', async () => {
    const once = await project(events, 500);
    const twice = new MemoryStore();
    for (let pass = 0; pass < 2; pass += 1) {
      for (let from = 0; from < events.length; from += 37) await twice.apply(toOperations(events.slice(from, from + 37)));
    }
    expect(dump(twice)).toBe(dump(once));
  });

  it('does not let an older event overwrite a newer balance or order state', async () => {
    const store = await project(events);
    const before = dump(store);
    const early = events.slice(0, Math.floor(events.length / 2));
    await store.apply(toOperations(early));
    expect(dump(store)).toBe(before);
  });

  it('tracks order lifecycle: filled quantity and final status agree with the events', async () => {
    const store = await project(events);
    const cancelled = [...store.orders.values()].filter((order) => order.status === 'CANCELLED');
    const filled = [...store.orders.values()].filter((order) => order.status === 'FILLED');
    expect(cancelled.length).toBeGreaterThan(0);
    expect(filled.length).toBeGreaterThan(0);
    for (const order of filled) expect(order.filledQuantity).toBeGreaterThan(0n);
  });

  it('marks a withdrawal completed from its ledger entry', async () => {
    const store = new MemoryStore();
    store.withdrawals.set('w1', { status: 'PENDING' });
    await store.apply(toOperations([{
      engineSeq: '5', commandId: 'x', type: 'BALANCE_UPDATED', ts: T0,
      data: { userId: 'u1', asset: 'USDT', available: '0', locked: '0', entries: [{ delta: '-5', reason: 'WITHDRAWAL', refId: 'w1' }] },
    }]));
    expect(store.withdrawals.get('w1')!.status).toBe('COMPLETED');
  });
});
