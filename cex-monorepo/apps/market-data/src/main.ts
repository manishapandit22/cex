import { Redis } from 'ioredis';
import { loadConfig } from '@cex/config';
import { createLogger } from '@cex/logger';
import { MarketDataRunner } from './runner.js';

const config = loadConfig();
const log = createLogger('market-data');
log.level = config.LOG_LEVEL;
const redis = new Redis(config.REDIS_URL);

const { md, resumeFrom } = await MarketDataRunner.resume(redis);
log.info({ resumeFrom, lastEngineSeq: md.lastSeq.toString() }, 'Market data state loaded');
const runner = new MarketDataRunner(redis, md, { logger: log });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'Stopping market data');
  await runner.stop();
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
