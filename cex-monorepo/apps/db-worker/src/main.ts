import { Redis } from 'ioredis';
import { loadConfig } from '@cex/config';
import { prisma } from '@cex/db';
import { createLogger } from '@cex/logger';
import { Registry, registerProcessMetrics, serveMetrics } from '@cex/metrics';
import { rebuildProjection } from './rebuild.js';
import { PrismaStore } from './store.js';
import { DbWorker } from './worker.js';

const config = loadConfig();
const log = createLogger('db-worker');
log.level = config.LOG_LEVEL;
const redis = new Redis(config.REDIS_URL);

if (process.argv[2] === 'rebuild') {
  if (!process.argv.includes('--yes')) {
    console.error('rebuild deletes every order, trade, ledger entry and balance row. Stop the worker, then pass --yes.');
    process.exit(2);
  }
  await rebuildProjection(prisma, redis);
  log.warn({}, 'Projection emptied and the dbw group rewound; start the worker to rebuild');
  await redis.quit();
  await prisma.$disconnect();
  process.exit(0);
}

const store = new PrismaStore(prisma);
const worker = new DbWorker(redis, store, { logger: log });

// The worker's own dbw_* metrics, plus process metrics, on a port that is never published outside the private network.
const processMetrics = new Registry();
registerProcessMetrics(processMetrics);
const metricsServer = await serveMetrics(
  { render: () => `${worker.metrics.render()}${processMetrics.render()}` },
  Number(process.env.METRICS_PORT ?? 9102),
  async () => { try { await store.ping(); return true; } catch { return false; } },
);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'Stopping DB worker');
  await worker.stop();
  await metricsServer.close();
  await redis.quit();
  await prisma.$disconnect();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await worker.start();
worker.done.catch(async () => {
  await redis.quit();
  await prisma.$disconnect();
  process.exit(1);
});
