import { Redis } from 'ioredis';
import { loadConfig } from '@cex/config';
import { createLogger } from '@cex/logger';
import { Registry, registerProcessMetrics, serveMetrics } from '@cex/metrics';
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
let stopping = false;
let failed = false;
const registry = new Registry();
registerProcessMetrics(registry);
const runner = new EngineRunner(redis, state, { logger: log, persistence, registry });
// Never published outside the private network: Prometheus scrapes it, and the container health check reads /healthz.
const metricsServer = await serveMetrics(registry, Number(process.env.METRICS_PORT ?? 9101), () => !stopping && !failed);

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'Stopping engine');
  await runner.stop();
  persistence.close();
  await metricsServer.close();
  await redis.quit();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await runner.start();
runner.done.catch(async () => {
  // Report unhealthy and stay up for a few seconds, so a scrape can see engine_invariant_failures_total before the
  // process goes. The supervisor restarts it; recovery will refuse to start on state that breaks an invariant.
  failed = true;
  await new Promise((resolve) => setTimeout(resolve, 5000));
  await redis.quit();
  process.exit(1);
});
