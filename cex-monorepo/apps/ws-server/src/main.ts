import { Redis } from 'ioredis';
import { loadConfig } from '@cex/config';
import { createLogger } from '@cex/logger';
import { KEY, type DepthSnapshot, type TickerSnapshot } from '@cex/types';
import { Hub } from './hub.js';
import { startWsServer } from './server.js';
import { verifyAccessToken } from './token.js';

const config = loadConfig();
const log = createLogger('ws-server');
log.level = config.LOG_LEVEL;

// A connection in subscriber mode can do nothing else, so snapshots are read on a second one.
const subscriber = new Redis(config.REDIS_URL);
const reader = new Redis(config.REDIS_URL);

async function readJson<T>(key: string): Promise<T | null> {
  const raw = await reader.get(key);
  return raw === null ? null : (JSON.parse(raw) as T);
}

const hub = new Hub(
  {
    subscribe: (channel) => void subscriber.subscribe(channel).catch((error: unknown) => log.error({ err: error, channel }, 'Subscribe failed')),
    unsubscribe: (channel) => void subscriber.unsubscribe(channel).catch((error: unknown) => log.error({ err: error, channel }, 'Unsubscribe failed')),
  },
  {
    depth: (market) => readJson<DepthSnapshot>(KEY.depth(market)),
    ticker: (market) => readJson<TickerSnapshot>(KEY.ticker(market)),
  },
  { verifyToken: (token) => verifyAccessToken(token, config.JWT_ACCESS_SECRET) },
);
subscriber.on('message', (channel: string, message: string) => hub.onChannelMessage(channel, message));

const server = await startWsServer({ port: config.WS_PORT, hub });
log.info({ port: server.port }, 'WebSocket server listening');

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'Stopping WebSocket server');
  await server.close();
  subscriber.disconnect();
  await reader.quit();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
