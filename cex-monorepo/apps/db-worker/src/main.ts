import http from 'node:http';
import { Redis } from 'ioredis';
import { loadConfig } from '@cex/config';
import { prisma } from '@cex/db';
import { createLogger } from '@cex/logger';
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

const worker = new DbWorker(redis, new PrismaStore(prisma), { logger: log });

const metricsPort = Number(process.env.DBW_METRICS_PORT ?? 0);
const metricsServer = metricsPort > 0
  ? http.createServer((_request, response) => {
      response.setHeader('content-type', 'text/plain; version=0.0.4');
      response.end(worker.metrics.render());
    }).listen(metricsPort)
  : null;

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'Stopping DB worker');
  await worker.stop();
  metricsServer?.close();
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
