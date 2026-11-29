/**
 * Nightly reconciliation (Phase 18 step 7): engine balances against Postgres, and conservation per asset.
 *
 *   npm run reconcile                       (reads ENGINE_DATA_DIR and DATABASE_URL from the environment / .env)
 *   npm run reconcile -- --attempts 5 --delay-ms 3000
 *   npm run reconcile -- --metrics-file /var/lib/node_exporter/textfile/reconcile.prom   (for the alerts)
 *
 * The engine's state is rebuilt read-only from its newest snapshot and journal (nothing on disk is changed, so it is
 * safe beside a running engine). Postgres is read fresh on every reading. Exit code 0 means zero drift; 1 means drift
 * that was still there on every reading, or a total that does not add up; 2 means it could not run.
 */
import { loadConfig } from '@cex/config';
import { prisma } from '@cex/db';
import { Ledger } from '../apps/engine/src/engine/index.js';
import { recoverState } from '../apps/engine/src/persistence/index.js';
import { renameSync, writeFileSync } from 'node:fs';
import { reconcileMetricsText, runReconciliation, summarise, type Reading, type RunResult } from '../apps/db-worker/src/reconcile.js';

function arg(name: string, fallback: number): number {
  const at = process.argv.indexOf(`--${name}`);
  const value = at === -1 ? fallback : Number(process.argv[at + 1]);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--${name} must be a whole number.`);
  return value;
}

/** Written whole then renamed into place, so the collector never reads half a file. */
function writeMetrics(file: string | undefined, result: RunResult | null): void {
  if (!file) return;
  writeFileSync(`${file}.tmp`, reconcileMetricsText(result, Math.floor(Date.now() / 1000)));
  renameSync(`${file}.tmp`, file);
}

async function readBoth(dataDir: string): Promise<Reading> {
  const { state } = recoverState(dataDir, false, undefined, true);
  if (!(state.balances instanceof Ledger)) throw new Error('The engine state has no ledger.');
  const [balances, fees] = await Promise.all([
    prisma.balance.findMany({ include: { asset: { select: { symbol: true } } } }),
    prisma.ledgerEntry.groupBy({ by: ['asset'], where: { userId: 'system:fees' }, _sum: { delta: true } }),
  ]);
  return {
    engine: state.balances.snapshot(),
    engineSeq: state.seq,
    db: balances.map((row) => ({ userId: row.userId, asset: row.asset.symbol, available: row.available, locked: row.locked, lastEngineSeq: row.lastEngineSeq })),
    fees: fees.map((row) => ({ asset: row.asset, total: row._sum.delta ?? 0n })),
  };
}

async function main(): Promise<number> {
  const config = loadConfig();
  const result = await runReconciliation({ read: () => readBoth(config.ENGINE_DATA_DIR), attempts: arg('attempts', 3), delayMs: arg('delay-ms', 2000) });
  const metricsFile = process.argv.includes('--metrics-file') ? process.argv[process.argv.indexOf('--metrics-file') + 1] : undefined;
  writeMetrics(metricsFile, result);
  console.log(summarise(result.report));
  if (result.clearedByLaterReading) console.log(`(A difference on an earlier reading was gone by reading ${result.readings}: the projection was catching up.)`);
  console.log(`Readings taken: ${result.readings}.`);
  return result.report.ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error('Reconciliation could not run:', error instanceof Error ? error.message : error);
    const at = process.argv.indexOf('--metrics-file');
    if (at !== -1) writeMetrics(process.argv[at + 1], null); // so "could not run" is an alert, not silence
    process.exit(2);
  })
  .finally(() => void prisma.$disconnect());
