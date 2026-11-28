import { Redis } from 'ioredis';
import { loadConfig } from '@cex/config';
import { createLogger } from '@cex/logger';
import { Persistence } from './persistence/index.js';
import { EngineRunner } from './runner/index.js';

const config = loadConfig();
const log = createLogger('engine');
log.level = config.LOG_LEVEL;
const redis = new Redis(config.REDIS_URL);

if (config.SEED_FROM_DB) {
  log.warn({}, 'SEED_FROM_DB is set but no seed source exists until the DB worker (Phase 11); starting empty');
}
// Newest valid snapshot plus journal replay. Startup aborts if the recovered state breaks an invariant.
const { persistence, state, report } = await Persistence.open({
  dir: config.ENGINE_DATA_DIR,
  fsync: config.ENGINE_FSYNC_MS === 0 ? 'always' : config.ENGINE_FSYNC_MS,
  snapshotEveryN: config.SNAPSHOT_EVERY_N,
  assertInvariants: config.ENGINE_ASSERT,
  logger: log,
});
log.info({ ...report }, 'Engine state recovered');
const runner = new EngineRunner(redis, state, { logger: log, persistence });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'Stopping engine');
  await runner.stop();
  persistence.close();
  await redis.quit();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await runner.start();
runner.done.catch(async () => {
  await redis.quit();
  process.exit(1);
});
