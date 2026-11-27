import { Redis } from 'ioredis';
import { loadConfig } from '@cex/config';
import { createLogger } from '@cex/logger';
import { createState } from './engine/index.js';
import { EngineRunner } from './runner/index.js';

const config = loadConfig();
const log = createLogger('engine');
log.level = config.LOG_LEVEL;
const redis = new Redis(config.REDIS_URL);

// Phase 10 replaces this empty state with the newest snapshot plus journal replay.
const runner = new EngineRunner(redis, createState({ assertInvariants: config.ENGINE_ASSERT }), { logger: log });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'Stopping engine');
  await runner.stop();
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
