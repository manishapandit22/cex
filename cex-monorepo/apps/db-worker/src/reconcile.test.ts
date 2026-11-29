import { describe, expect, it } from 'vitest';
import { Ledger } from '../../engine/src/engine/index.js';
import { simulate } from '../../engine/src/test-utils/simulate.js';
import { toOperations } from './project.js';
import { reconcile, reconcileMetricsText, runReconciliation, summarise, type DbBalance, type DbFee, type EngineLedger } from './reconcile.js';
import { MemoryStore } from './store.js';

/** A real engine run, projected the way the DB worker projects it: the two sides, as they would be in production. */
async function world(commands = 4000): Promise<{ engine: EngineLedger; seq: bigint; db: DbBalance[]; fees: DbFee[]; store: MemoryStore }> {
  const { events, ledger, state } = simulate(31, commands);
  const store = new MemoryStore();
  for (let from = 0; from < events.length; from += 500) await store.apply(toOperations(events.slice(from, from + 500)));
  return { engine: ledger.snapshot(), seq: state.seq, ...fromStore(store), store };
}

function fromStore(store: MemoryStore): { db: DbBalance[]; fees: DbFee[] } {
  const db = [...store.balances].map(([k, row]) => {
    const [userId = '', asset = ''] = k.split('|');
    return { userId, asset, available: row.available, locked: row.locked, lastEngineSeq: row.lastEngineSeq };
  });
  const fees = new Map<string, bigint>();
  for (const entry of store.ledger.values()) if (entry.userId === 'system:fees') fees.set(entry.asset as string, (fees.get(entry.asset as string) ?? 0n) + entry.delta);
  return { db, fees: [...fees].map(([asset, total]) => ({ asset, total })) };
}

describe('reconcile', () => {
  it('finds zero drift between an engine and its own projection, and every asset adds up', async () => {
    const w = await world();
    expect(w.db.length).toBeGreaterThanOrEqual(10);
    expect(w.fees.length).toBeGreaterThan(0);
    const report = reconcile(w.engine, w.seq, w.db, w.fees);
    expect(report.ok).toBe(true);
    expect(report.drift).toEqual([]);
    expect(report.feeDrift).toEqual([]);
    expect(report.assets.length).toBeGreaterThan(0);
    for (const asset of report.assets) {
      expect(asset.engineHeld).toBe(asset.expected);
      expect(asset.dbHeld).toBe(asset.expected);
    }
    expect(summarise(report)).toMatch(/RECONCILED: zero drift\./);
  });

  it('notices a balance that differs by a single unit', async () => {
    const w = await world();
    const db = w.db.map((row, i) => (i === 3 ? { ...row, available: row.available + 1n } : row));
    const report = reconcile(w.engine, w.seq, db, w.fees);
    expect(report.ok).toBe(false);
    expect(report.drift).toHaveLength(1);
    expect(report.drift[0]).toMatchObject({ kind: 'mismatch', userId: w.db[3]!.userId, asset: w.db[3]!.asset });
    expect(report.drift[0]!.db.available - report.drift[0]!.engine.available).toBe(1n);
    // The same unit also shows up as Postgres no longer adding up for that asset.
    expect(report.assets.find((a) => a.asset === w.db[3]!.asset)!.dbOk).toBe(false);
    expect(summarise(report)).toMatch(/DRIFT FOUND/);
  });

  it('notices a missing row, a row the engine does not know, and locked drifting while available does not', async () => {
    const w = await world();
    const withLocked = w.db.find((row) => row.locked > 0n)!;
    const missing = w.db.find((row) => row.available > 0n && row !== withLocked)!;
    const db = w.db.filter((row) => row !== missing).map((row) => (row === withLocked ? { ...row, locked: row.locked - 1n, available: row.available + 1n } : row));
    db.push({ userId: 'ghost', asset: 'USDT', available: 5n, locked: 0n, lastEngineSeq: w.seq });
    const report = reconcile(w.engine, w.seq, db, w.fees);
    const kinds = Object.fromEntries(report.drift.map((d) => [`${d.userId}/${d.asset}`, d.kind]));
    expect(kinds[`${missing.userId}/${missing.asset}`]).toBe('missing-in-db');
    expect(kinds['ghost/USDT']).toBe('unknown-to-engine');
    expect(kinds[`${withLocked.userId}/${withLocked.asset}`]).toBe('mismatch'); // total unchanged, split wrong: still drift
    expect(report.ok).toBe(false);
  });

  it('treats an absent row and an all-zero balance as the same thing', async () => {
    const w = await world();
    const engine: EngineLedger = { ...w.engine, accounts: [...w.engine.accounts, ['zed', 'USDT', '0', '0']] };
    expect(reconcile(engine, w.seq, w.db, w.fees).ok).toBe(true);
    expect(reconcile(w.engine, w.seq, [...w.db, { userId: 'zed', asset: 'USDT', available: 0n, locked: 0n, lastEngineSeq: 1n }], w.fees).ok).toBe(true);
  });

  it('flags fee drift, in either direction', async () => {
    const w = await world();
    const report = reconcile(w.engine, w.seq, w.db, w.fees.map((fee, i) => (i === 0 ? { ...fee, total: fee.total - 1n } : fee)));
    expect(report.ok).toBe(false);
    expect(report.feeDrift).toEqual([{ asset: w.fees[0]!.asset, engine: w.fees[0]!.total, db: w.fees[0]!.total - 1n }]);
    expect(reconcile(w.engine, w.seq, w.db, []).feeDrift.length).toBe(w.fees.length); // fees missing entirely
  });

  it('catches an engine that does not add up, independently of Postgres', async () => {
    const w = await world();
    const accounts = w.engine.accounts.map((row, i): EngineLedger['accounts'][number] => (i === 0 ? [row[0], row[1], (BigInt(row[2]) + 1n).toString(), row[3]] : row));
    const report = reconcile({ ...w.engine, accounts }, w.seq, w.db, w.fees);
    const broken = report.assets.find((a) => !a.engineOk)!;
    expect(broken.engineHeld - broken.expected).toBe(1n);
    expect(report.ok).toBe(false);
    expect(summarise(report)).toMatch(/ENGINE CONSERVATION BROKEN/);
  });

  it('handles empty systems', () => {
    const report = reconcile({ feeAccount: 'system:fees', accounts: [], deposited: [], withdrawn: [] }, 0n, [], []);
    expect(report).toMatchObject({ ok: true, usersCompared: 0, drift: [], assets: [] });
  });

  it('a Ledger snapshot is accepted as it is', () => {
    const ledger = new Ledger();
    ledger.deposit('u1', 'USDT', 100n, 'd1');
    expect(reconcile(ledger.snapshot(), 1n, [{ userId: 'u1', asset: 'USDT', available: 100n, locked: 0n, lastEngineSeq: 1n }], []).ok).toBe(true);
  });
});

describe('runReconciliation', () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number): Promise<void> => { sleeps.push(ms); };

  it('passes on the first reading when the sides agree, without waiting', async () => {
    const w = await world(1500);
    sleeps.length = 0;
    const result = await runReconciliation({ read: async () => ({ engine: w.engine, engineSeq: w.seq, db: w.db, fees: w.fees }), sleep });
    expect(result).toMatchObject({ readings: 1, clearedByLaterReading: false });
    expect(result.report.ok).toBe(true);
    expect(sleeps).toEqual([]);
  });

  it('reads again after a pause, and does not call a difference drift once a later reading agrees', async () => {
    const w = await world(1500);
    const behind = w.db.map((row, i) => (i === 0 ? { ...row, available: row.available - 1n } : row));
    const readings = [behind, behind, w.db]; // the projection catches up on the third look
    sleeps.length = 0;
    const result = await runReconciliation({ read: async () => ({ engine: w.engine, engineSeq: w.seq, db: readings.shift()!, fees: w.fees }), attempts: 5, delayMs: 250, sleep });
    expect(result.report.ok).toBe(true);
    expect(result).toMatchObject({ readings: 3, clearedByLaterReading: true });
    expect(sleeps).toEqual([250, 250]);
  });

  it('fails when the difference is still there on every reading, and stops asking after the last', async () => {
    const w = await world(1500);
    const wrong = w.db.map((row, i) => (i === 0 ? { ...row, locked: row.locked + 5n } : row));
    sleeps.length = 0;
    let taken = 0;
    const result = await runReconciliation({ read: async () => { taken += 1; return { engine: w.engine, engineSeq: w.seq, db: wrong, fees: w.fees }; }, attempts: 3, delayMs: 10, sleep });
    expect(result.report.ok).toBe(false);
    expect(result.report.drift).toHaveLength(1);
    expect(result).toMatchObject({ readings: 3, clearedByLaterReading: false });
    expect(taken).toBe(3);
    expect(sleeps).toEqual([10, 10]); // between readings, not after the last
  });

  it('always takes at least one reading', async () => {
    const w = await world(1000);
    let taken = 0;
    await runReconciliation({ read: async () => { taken += 1; return { engine: w.engine, engineSeq: w.seq, db: w.db, fees: w.fees }; }, attempts: 0, sleep });
    expect(taken).toBe(1);
  });
});

describe('reconcileMetricsText', () => {
  it('says ok with zero counts after a clean run', async () => {
    const w = await world(1200);
    const result = await runReconciliation({ read: async () => ({ engine: w.engine, engineSeq: w.seq, db: w.db, fees: w.fees }), sleep: async () => undefined });
    const text = reconcileMetricsText(result, 1_700_000_000);
    expect(text).toMatch(/^reconcile_ok 1$/m);
    expect(text).toMatch(/^reconcile_could_not_run 0$/m);
    expect(text).toMatch(/^reconcile_last_run_timestamp_seconds 1700000000$/m);
    expect(text).toMatch(/^reconcile_drift_balances 0$/m);
    expect(text).toMatch(/^reconcile_unbalanced_assets 0$/m);
    expect(text).toMatch(/^reconcile_readings 1$/m);
  });

  it('says not ok, with counts, after drift', async () => {
    const w = await world(1200);
    const db = w.db.map((row, i) => (i < 2 ? { ...row, available: row.available + 1n } : row));
    const result = await runReconciliation({ read: async () => ({ engine: w.engine, engineSeq: w.seq, db, fees: [] }), attempts: 2, delayMs: 0, sleep: async () => undefined });
    const text = reconcileMetricsText(result, 5);
    expect(text).toMatch(/^reconcile_ok 0$/m);
    expect(text).toMatch(/^reconcile_drift_balances 2$/m);
    expect(Number(/^reconcile_fee_drift_assets (\d+)$/m.exec(text)![1])).toBeGreaterThan(0); // fees were missing too
    expect(Number(/^reconcile_unbalanced_assets (\d+)$/m.exec(text)![1])).toBeGreaterThan(0);
    expect(text).toMatch(/^reconcile_readings 2$/m);
  });

  it('says it could not run, and is not ok, when nothing could be compared', () => {
    const text = reconcileMetricsText(null, 9);
    expect(text).toMatch(/^reconcile_ok 0$/m);
    expect(text).toMatch(/^reconcile_could_not_run 1$/m);
    expect(text).not.toMatch(/reconcile_drift_balances/);
    expect(text.endsWith('\n')).toBe(true);
  });
});
