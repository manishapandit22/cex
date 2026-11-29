/**
 * Reconciliation (Phase 18 step 7): do Postgres and the engine agree about every balance, and does each asset
 * still add up? Pure comparison over plain data, so it can be tested without either system; scripts/reconcile.ts
 * gathers the data and calls it.
 */

/** The engine's ledger as `Ledger.snapshot()` gives it (the parts that matter here). */
export interface EngineLedger {
  feeAccount: string;
  accounts: Array<[userId: string, asset: string, available: string, locked: string]>;
  deposited: Array<[asset: string, amount: string]>;
  withdrawn: Array<[asset: string, amount: string]>;
}

export interface DbBalance { userId: string; asset: string; available: bigint; locked: bigint; lastEngineSeq: bigint; }
export interface DbFee { asset: string; total: bigint; }

export interface Amounts { available: bigint; locked: bigint; }

export interface BalanceDrift {
  kind: 'mismatch' | 'missing-in-db' | 'unknown-to-engine';
  userId: string;
  asset: string;
  engine: Amounts;
  db: Amounts;
}

export interface AssetCheck {
  asset: string;
  /** Everything held in the engine, fee account included. */
  engineHeld: bigint;
  /** Deposits minus completed withdrawals, from the engine's own totals. */
  expected: bigint;
  /** The same sum from Postgres: user balances plus collected fees. */
  dbHeld: bigint;
  engineOk: boolean;
  dbOk: boolean;
}

export interface ReconcileReport {
  engineSeq: string;
  ok: boolean;
  usersCompared: number;
  drift: BalanceDrift[];
  feeDrift: Array<{ asset: string; engine: bigint; db: bigint }>;
  assets: AssetCheck[];
}

const zero: Amounts = { available: 0n, locked: 0n };
const key = (userId: string, asset: string): string => `${userId}\u0000${asset}`;
const sum = (map: Map<string, bigint>, asset: string, amount: bigint): void => { map.set(asset, (map.get(asset) ?? 0n) + amount); };

/**
 * One comparison of one reading of each side. While the system is running, the projection can trail the engine by
 * milliseconds, so a difference on a single reading is not yet drift: nothing in a balance row says whether it is
 * behind or wrong. The caller reads again after a pause; drift is a difference that is still there on every reading.
 */
export function reconcile(engine: EngineLedger, engineSeq: bigint, db: readonly DbBalance[], dbFees: readonly DbFee[]): ReconcileReport {
  const fromEngine = new Map<string, Amounts>();
  const engineHeld = new Map<string, bigint>();
  const engineFees = new Map<string, bigint>();
  for (const [userId, asset, available, locked] of engine.accounts) {
    const amounts = { available: BigInt(available), locked: BigInt(locked) };
    sum(engineHeld, asset, amounts.available + amounts.locked);
    if (userId === engine.feeAccount) sum(engineFees, asset, amounts.available + amounts.locked);
    else fromEngine.set(key(userId, asset), amounts);
  }

  const fromDb = new Map<string, DbBalance>(db.map((row) => [key(row.userId, row.asset), row]));
  const drift: BalanceDrift[] = [];
  const keys = new Set([...fromEngine.keys(), ...fromDb.keys()]);
  for (const k of keys) {
    const [userId = '', asset = ''] = k.split('\u0000');
    const e = fromEngine.get(k) ?? zero;
    const row = fromDb.get(k);
    const d = row ? { available: row.available, locked: row.locked } : zero;
    if (e.available === d.available && e.locked === d.locked) continue;
    drift.push({
      kind: !row ? 'missing-in-db' : !fromEngine.has(k) ? 'unknown-to-engine' : 'mismatch',
      userId, asset, engine: e, db: d,
    });
  }
  drift.sort((a, b) => (a.userId + a.asset < b.userId + b.asset ? -1 : 1));

  const dbFeeTotals = new Map(dbFees.map((fee) => [fee.asset, fee.total]));
  const feeDrift: ReconcileReport['feeDrift'] = [];
  for (const asset of new Set([...engineFees.keys(), ...dbFeeTotals.keys()])) {
    const e = engineFees.get(asset) ?? 0n;
    const d = dbFeeTotals.get(asset) ?? 0n;
    if (e !== d) feeDrift.push({ asset, engine: e, db: d });
  }

  const deposited = new Map(engine.deposited.map(([asset, amount]) => [asset, BigInt(amount)]));
  const withdrawn = new Map(engine.withdrawn.map(([asset, amount]) => [asset, BigInt(amount)]));
  const dbUserHeld = new Map<string, bigint>();
  for (const row of db) sum(dbUserHeld, row.asset, row.available + row.locked);
  const assets: AssetCheck[] = [];
  for (const asset of [...new Set([...engineHeld.keys(), ...deposited.keys(), ...withdrawn.keys(), ...dbUserHeld.keys(), ...dbFeeTotals.keys()])].sort()) {
    const held = engineHeld.get(asset) ?? 0n;
    const expected = (deposited.get(asset) ?? 0n) - (withdrawn.get(asset) ?? 0n);
    const dbHeld = (dbUserHeld.get(asset) ?? 0n) + (dbFeeTotals.get(asset) ?? 0n);
    assets.push({ asset, engineHeld: held, expected, dbHeld, engineOk: held === expected, dbOk: dbHeld === expected });
  }

  const ok = drift.length === 0 && feeDrift.length === 0 && assets.every((a) => a.engineOk && a.dbOk);
  return { engineSeq: engineSeq.toString(), ok, usersCompared: keys.size, drift, feeDrift, assets };
}

const text = (value: bigint): string => value.toString();

/** A short, readable account of a report, for the terminal and the nightly log. */
export function summarise(report: ReconcileReport): string {
  const lines = [`Engine seq ${report.engineSeq}; ${report.usersCompared} user/asset balances compared.`];
  for (const a of report.assets) {
    lines.push(`  ${a.asset}: engine holds ${text(a.engineHeld)}, deposits minus withdrawals ${text(a.expected)}${a.engineOk ? '' : '  <-- ENGINE CONSERVATION BROKEN'}; Postgres holds ${text(a.dbHeld)}${a.dbOk ? '' : '  <-- POSTGRES DOES NOT ADD UP'}`);
  }
  for (const d of report.drift.slice(0, 20)) {
    lines.push(`  ${d.kind}: ${d.userId} ${d.asset}  engine ${text(d.engine.available)}/${text(d.engine.locked)}  postgres ${text(d.db.available)}/${text(d.db.locked)}`);
  }
  if (report.drift.length > 20) lines.push(`  ... and ${report.drift.length - 20} more`);
  for (const f of report.feeDrift) lines.push(`  fee drift ${f.asset}: engine ${text(f.engine)}, postgres ${text(f.db)}`);
  lines.push(report.ok ? 'RECONCILED: zero drift.' : 'DRIFT FOUND.');
  return lines.join('\n');
}

export interface Reading {
  engine: EngineLedger;
  engineSeq: bigint;
  db: DbBalance[];
  fees: DbFee[];
}

export interface RunOptions {
  read(): Promise<Reading>;
  /** Fresh readings to take before calling a difference drift. */
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RunResult {
  report: ReconcileReport;
  readings: number;
  /** Differences seen on an earlier reading that were gone by the last one: the projection catching up, not drift. */
  clearedByLaterReading: boolean;
}

/**
 * Reconciles, and on a difference reads both sides again after a pause, up to `attempts` times. The run passes as
 * soon as one reading agrees; it fails only when the last reading still disagrees, after every earlier one did too.
 */
export async function runReconciliation(options: RunOptions): Promise<RunResult> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const delayMs = options.delayMs ?? 2000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let report: ReconcileReport | undefined;
  let sawDifference = false;
  for (let reading = 1; reading <= attempts; reading += 1) {
    const taken = await options.read();
    report = reconcile(taken.engine, taken.engineSeq, taken.db, taken.fees);
    if (report.ok) return { report, readings: reading, clearedByLaterReading: sawDifference };
    sawDifference = true;
    if (reading < attempts) await sleep(delayMs);
  }
  return { report: report as ReconcileReport, readings: attempts, clearedByLaterReading: false };
}

/**
 * The result as Prometheus text, for node_exporter's textfile collector. `reconcile_ok` is 1 only when the last run
 * found zero drift; `reconcile_last_run_timestamp_seconds` lets an alert fire when the job has stopped running.
 */
export function reconcileMetricsText(result: Pick<RunResult, 'report' | 'readings'> | null, nowSeconds: number): string {
  const lines = [
    '# HELP reconcile_ok 1 if the last reconciliation found zero drift and every asset adds up, else 0.',
    '# TYPE reconcile_ok gauge',
    `reconcile_ok ${result?.report.ok ? 1 : 0}`,
    '# HELP reconcile_last_run_timestamp_seconds When the last reconciliation finished (whether or not it passed).',
    '# TYPE reconcile_last_run_timestamp_seconds gauge',
    `reconcile_last_run_timestamp_seconds ${nowSeconds}`,
    '# HELP reconcile_could_not_run 1 if the last attempt failed before it could compare anything (database or engine data unreachable).',
    '# TYPE reconcile_could_not_run gauge',
    `reconcile_could_not_run ${result === null ? 1 : 0}`,
  ];
  if (result) {
    lines.push(
      '# HELP reconcile_drift_balances Balances that differ between the engine and Postgres on the last reading.',
      '# TYPE reconcile_drift_balances gauge', `reconcile_drift_balances ${result.report.drift.length}`,
      '# HELP reconcile_fee_drift_assets Assets whose collected fees differ between the engine and Postgres.',
      '# TYPE reconcile_fee_drift_assets gauge', `reconcile_fee_drift_assets ${result.report.feeDrift.length}`,
      '# HELP reconcile_unbalanced_assets Assets whose totals do not add up, in the engine or in Postgres.',
      '# TYPE reconcile_unbalanced_assets gauge', `reconcile_unbalanced_assets ${result.report.assets.filter((a) => !a.engineOk || !a.dbOk).length}`,
      '# HELP reconcile_readings Readings taken in the last run.',
      '# TYPE reconcile_readings gauge', `reconcile_readings ${result.readings}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
