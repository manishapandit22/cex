/**
 * NOT YET RUN against Postgres (the replay it relies on is tested: apps/db-worker/src/catch-up.test.ts).
 *
 * Brings Postgres up to the engine's state by re-running the engine's journal and projecting the events. Use it after a
 * restore, when the database came from an older dump than the engine data: the DB worker only reads the Redis stream,
 * which a restore leaves empty, so it cannot fill the gap.
 *
 *   npm run projection:catch-up -- --dry-run     say what it would do, write nothing
 *   npm run projection:catch-up                  do it
 *
 * It looks at what Postgres already holds (the highest engine sequence in orders, trades, balances and the ledger),
 * starts from the engine's newest snapshot at or below that, and writes every event after it. Writes are idempotent, so
 * anything Postgres already has is written again harmlessly, and running this twice changes nothing. The engine's data
 * is only read. Stop the DB worker and the engine first so nothing else is writing.
 *
 * Exit 0 on success, 1 if it cannot reach back far enough (use an older engine backup), 2 if it could not run.
 */
import { loadConfig } from '@cex/config';
import { prisma } from '@cex/db';
import { toOperations } from '../apps/db-worker/src/project.js';
import { PrismaStore } from '../apps/db-worker/src/store.js';
import { replayEvents } from '../apps/engine/src/persistence/index.js';

async function projectedSeq(): Promise<bigint> {
  const [balance, order, trade, ledger] = await Promise.all([
    prisma.balance.aggregate({ _max: { lastEngineSeq: true } }),
    prisma.order.aggregate({ _max: { engineSeq: true } }),
    prisma.trade.aggregate({ _max: { engineSeq: true } }),
    prisma.ledgerEntry.aggregate({ _max: { engineSeq: true } }),
  ]);
  return [balance._max.lastEngineSeq, order._max.engineSeq, trade._max.engineSeq, ledger._max.engineSeq]
    .reduce<bigint>((highest, value) => (value !== null && value > highest ? value : highest), 0n);
}

async function main(): Promise<number> {
  const config = loadConfig();
  const dryRun = process.argv.includes('--dry-run');
  const seq = await projectedSeq();
  console.log(`Postgres holds events up to engine sequence ${seq}.`);
  const store = new PrismaStore(prisma);
  let written = 0;
  try {
    const report = await replayEvents(config.ENGINE_DATA_DIR, { maxSnapshotSeq: seq }, async (events) => {
      if (!dryRun) await store.apply(toOperations(events));
      written += events.length;
    });
    console.log(`Replayed ${report.commandsReplayed} commands from ${report.fromSnapshot === null ? 'the beginning of the journal' : `snapshot ${report.fromSnapshot}`} (engine sequence ${report.startSeq}) to ${report.endSeq}.`);
    console.log(`${dryRun ? 'Would write' : 'Wrote'} ${written} events; ${report.endSeq > seq ? `${report.endSeq - seq} of the engine's sequence numbers were missing from Postgres` : 'Postgres already held everything'}.`);
    if (report.ignoredTailBytes > 0) console.log(`Ignored ${report.ignoredTailBytes} bytes at the end of the journal that were not a whole record.`);
    if (!dryRun) console.log('Now run: npm run reconcile');
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    return /does not start at the beginning|No snapshot/.test(message) ? 1 : 2;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error('Could not run:', error instanceof Error ? error.message : error);
    process.exit(2);
  })
  .finally(() => void prisma.$disconnect());
