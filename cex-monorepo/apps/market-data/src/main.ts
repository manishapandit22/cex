import { Redis } from 'ioredis';
import { loadConfig } from '@cex/config';
import { createLogger } from '@cex/logger';
import { Registry, registerProcessMetrics, serveMetrics } from '@cex/metrics';
import { MarketDataRunner } from './runner.js';

const config = loadConfig();
const log = createLogger('market-data');
log.level = config.LOG_LEVEL;
const redis = new Redis(config.REDIS_URL);

const { md, resumeFrom } = await MarketDataRunner.resume(redis);
log.info({ resumeFrom, lastEngineSeq: md.lastSeq.toString() }, 'Market data state loaded');
const registry = new Registry();
registerProcessMetrics(registry);
const runner = new MarketDataRunner(redis, md, { logger: log, registry });
// Never published outside the private network.
const metricsServer = await serveMetrics(registry, Number(process.env.METRICS_PORT ?? 9103), async () => (await redis.ping()) === 'PONG');

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'Stopping market data');
  await runner.stop();
  await metricsServer.close();
  await redis.quit();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await runner.start(resumeFrom);
runner.done.catch(async () => {
  await redis.quit();
  process.exit(1);
});
