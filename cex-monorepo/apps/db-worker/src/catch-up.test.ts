import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Command, Event } from '@cex/types';
import { processCommand, createState, type EngineState } from '../../engine/src/engine/index.js';
import { Persistence, replayEvents } from '../../engine/src/persistence/index.js';
import { amt, createRng, SYMBOL } from '../../engine/src/test-utils/harness.js';
import { toOperations } from './project.js';
import { MemoryStore } from './store.js';
import { reconcile } from './reconcile.js';

const T0 = 1_700_000_000_000;

function script(seed: number, length: number): Command[] {
  const rng = createRng(seed);
  const commands: Command[] = [];
  const push = (type: Command['type'], payload: Command['payload'], userId?: string): void => {
    commands.push({ commandId: `c${commands.length}`, type, ts: T0 + commands.length, payload, ...(userId ? { userId } : {}) });
  };
  push('MARKET_CONFIG', { symbol: SYMBOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE' });
  for (const user of ['a', 'b', 'c']) {
    push('DEPOSIT', { asset: 'USDT', amount: amt('100000'), depositId: `d-${user}-u` }, user);
    push('DEPOSIT', { asset: 'SOL', amount: amt('1000'), depositId: `d-${user}-s` }, user);
  }
  const placed: Array<{ id: string; user: string }> = [];
  while (commands.length < length) {
    const user = ['a', 'b', 'c'][Math.floor(rng() * 3)]!;
    const id = `o${commands.length}`;
    const roll = rng();
    if (roll < 0.7 || placed.length === 0) {
      placed.push({ id, user });
      push('PLACE_ORDER', { orderId: id, market: SYMBOL, side: rng() < 0.5 ? 'BUY' : 'SELL', type: 'LIMIT', price: amt((99 + Math.floor(rng() * 21) / 10).toFixed(2)), quantity: amt(String(1 + Math.floor(rng() * 4))) }, user);
    } else if (roll < 0.85) {
      const target = placed[Math.floor(rng() * placed.length)]!;
      push('CANCEL_ORDER', { orderId: target.id, market: SYMBOL }, target.user);
    } else {
      push('WITHDRAW_REQUEST', { withdrawalId: `w${commands.length}`, asset: 'USDT', amount: amt('5') }, user);
    }
  }
  return commands;
}

const dump = (store: MemoryStore): string => JSON.stringify(
  [store.orders, store.trades, store.balances, store.ledger, store.withdrawals].map((map) => [...map].sort(([a], [b]) => (a < b ? -1 : 1))),
  (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
);

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catch-up-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** The engine runs; its data is persisted; and we keep every event it produced as the reference. */
async function engineRun(commands: Command[], snapshotEveryN: number): Promise<{ events: Event[]; state: EngineState }> {
  const { persistence, state } = await Persistence.open({ dir, fsync: 1_000_000, snapshotEveryN, snapshotEveryMs: 1e12, keepSnapshots: 50, assertInvariants: true });
  const events: Event[] = [];
  commands.forEach((command, i) => {
    const context = persistence.record(state, command, `${i + 1}-0`, T0 + i);
    const result = processCommand(state, command, context);
    if (!result.replayed) events.push(...result.events);
    persistence.commit(state);
  });
  persistence.close();
  return { events, state };
}

async function project(store: MemoryStore, events: Event[]): Promise<void> {
  for (let from = 0; from < events.length; from += 300) await store.apply(toOperations(events.slice(from, from + 300)));
}

describe('bringing Postgres up to date from the journal after a restore', () => {
  it('completes a projection that stopped partway, so every row matches a projection that never stopped', async () => {
    const commands = script(1, 500);
    const { events } = await engineRun(commands, 60);
    expect(events.length).toBeGreaterThan(1500);

    const complete = new MemoryStore();
    await project(complete, events);

    // "Postgres was restored from a dump": it holds everything up to some engine sequence and nothing after.
    const cut = BigInt(events[Math.floor(events.length * 0.55)]!.engineSeq);
    const restored = new MemoryStore();
    await project(restored, events.filter((e) => BigInt(e.engineSeq) <= cut));
    expect(dump(restored)).not.toBe(dump(complete));

    const seen: Event[] = [];
    const report = await replayEvents(dir, { maxSnapshotSeq: cut }, async (batch) => {
      seen.push(...batch);
      await restored.apply(toOperations(batch));
    });

    expect(dump(restored)).toBe(dump(complete));
    // It did not replay the whole history: it started from a snapshot at or below the cut, and what it produced is
    // exactly the tail of the engine's own events from that point.
    expect(report.fromSnapshot).not.toBeNull();
    expect(report.startSeq).toBeLessThanOrEqual(cut);
    expect(report.eventsEmitted).toBeLessThan(events.length);
    expect(seen).toEqual(events.filter((e) => BigInt(e.engineSeq) > report.startSeq));
    expect(report.endSeq).toBe(BigInt(events.at(-1)!.engineSeq));
  });

  it('leaves Postgres and the engine reconciling to zero drift', async () => {
    const commands = script(2, 450);
    const { events, state } = await engineRun(commands, 50);
    const cut = BigInt(events[Math.floor(events.length * 0.3)]!.engineSeq);
    const restored = new MemoryStore();
    await project(restored, events.filter((e) => BigInt(e.engineSeq) <= cut));
    await replayEvents(dir, { maxSnapshotSeq: cut }, (batch) => restored.apply(toOperations(batch)));

    const balances = [...restored.balances].map(([key, row]) => ({ userId: key.split('|')[0]!, asset: key.split('|')[1]!, available: row.available, locked: row.locked, lastEngineSeq: row.lastEngineSeq }));
    const fees = new Map<string, bigint>();
    for (const entry of restored.ledger.values()) if (entry.userId === 'system:fees') fees.set(entry.asset as string, (fees.get(entry.asset as string) ?? 0n) + entry.delta);
    const report = reconcile((state.balances as import('../../engine/src/engine/index.js').Ledger).snapshot(), state.seq, balances, [...fees].map(([asset, total]) => ({ asset, total })));
    expect(report.drift).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('is safe to run twice, and safe when Postgres already has everything', async () => {
    const commands = script(3, 300);
    const { events } = await engineRun(commands, 40);
    const complete = new MemoryStore();
    await project(complete, events);
    const before = dump(complete);
    for (let pass = 0; pass < 2; pass += 1) {
      await replayEvents(dir, { maxSnapshotSeq: BigInt(events.at(-1)!.engineSeq) }, (batch) => complete.apply(toOperations(batch)));
      expect(dump(complete)).toBe(before);
    }
    await replayEvents(dir, {}, (batch) => complete.apply(toOperations(batch))); // no limit: from the newest snapshot
    expect(dump(complete)).toBe(before);
  });

  it('starts from the very beginning when nothing was ever snapshotted and the journal is whole', async () => {
    const commands = script(4, 200);
    const { events } = await engineRun(commands, 1_000_000);
    const empty = new MemoryStore(); // a database restored from nothing
    const report = await replayEvents(dir, { maxSnapshotSeq: 0n }, (batch) => empty.apply(toOperations(batch)));
    expect(report.fromSnapshot).toBeNull();
    expect(report.startSeq).toBe(0n);
    const complete = new MemoryStore();
    await project(complete, events);
    expect(dump(empty)).toBe(dump(complete));
  });

  it('refuses to start from a point that would leave a hole, and says which backup to use instead', async () => {
    const commands = script(5, 400);
    await engineRun(commands, 50);
    // The engine kept only recent snapshots and journal: the oldest segments are gone.
    for (const name of fs.readdirSync(dir)) {
      if (/^journal-0+1\.log$/.test(name) || /^snapshot-0+(50|100)\.json$/.test(name)) fs.rmSync(path.join(dir, name));
    }
    await expect(replayEvents(dir, { maxSnapshotSeq: 3n }, () => undefined)).rejects.toThrow(/No snapshot at or before engine sequence 3/);
    // Including for an empty database, which needs the whole history: it too must be told the beginning is gone.
    await expect(replayEvents(dir, { maxSnapshotSeq: 0n }, () => undefined)).rejects.toThrow(/does not start at the beginning/);
  });

  it('does not touch the data directory, even with a half-written record at the end', async () => {
    const commands = script(6, 250);
    const { events } = await engineRun(commands, 1_000_000); // no snapshots, so the whole journal is there to read
    const segments = fs.readdirSync(dir).filter((n) => n.startsWith('journal-')).sort();
    fs.appendFileSync(path.join(dir, segments.at(-1)!), 'badc0de0\t{"n":999,"seq":"1","stre');
    const before = fs.readdirSync(dir).sort().map((n) => [n, fs.statSync(path.join(dir, n)).size]);
    const seen: Event[] = [];
    const report = await replayEvents(dir, { maxSnapshotSeq: 0n }, (batch) => { seen.push(...batch); });
    expect(report.ignoredTailBytes).toBeGreaterThan(0);
    expect(seen).toEqual(events.filter((e) => BigInt(e.engineSeq) > report.startSeq));
    expect(fs.readdirSync(dir).sort().map((n) => [n, fs.statSync(path.join(dir, n)).size])).toEqual(before);
  });

  it('refuses a directory that does not exist, and a journal with a gap', async () => {
    await expect(replayEvents(path.join(dir, 'nope'), {}, () => undefined)).rejects.toThrow(/does not exist/);
    const commands = script(7, 150);
    await engineRun(commands, 1_000_000);
    const journal = path.join(dir, fs.readdirSync(dir).find((n) => n.startsWith('journal-'))!);
    const lines = fs.readFileSync(journal, 'utf8').split('\n');
    lines.splice(40, 1); // a record lost from the middle
    fs.writeFileSync(journal, lines.join('\n'));
    await expect(replayEvents(dir, { maxSnapshotSeq: 0n }, () => undefined)).rejects.toThrow(/Journal gap|corrupt/);
  });

  it('produces the events the engine produced the first time, byte for byte (the commands are deterministic)', async () => {
    const commands = script(8, 260);
    const { events } = await engineRun(commands, 1_000_000);
    const seen: Event[] = [];
    await replayEvents(dir, { maxSnapshotSeq: 0n }, (batch) => { seen.push(...batch); });
    expect(JSON.stringify(seen)).toBe(JSON.stringify(events));
    void createState;
  });
});
