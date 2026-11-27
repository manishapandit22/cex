import { Redis } from 'ioredis';
import { STREAM_FIELD } from '@cex/types';

/**
 * Integration tests use the dev Redis but never database 0. Each test file passes its own database number
 * and flushes it, so files running in parallel do not see each other's streams.
 */
const BASE_URL = process.env.REDIS_TEST_URL ?? 'redis://:cex_dev_redis@localhost:6379';

export function testRedisUrl(db: number): string {
  return `${BASE_URL.replace(/\/\d+$/, '')}/${db}`;
}

export function connect(db: number): Redis {
  return new Redis(testRedisUrl(db), { maxRetriesPerRequest: 1 });
}

/** True when the test Redis answers; integration suites skip themselves otherwise. */
export async function redisAvailable(): Promise<boolean> {
  const probe = new Redis(testRedisUrl(15), { maxRetriesPerRequest: 0, lazyConnect: true, retryStrategy: () => null, connectTimeout: 1000 });
  try {
    await probe.connect();
    await probe.ping();
    return true;
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
}

/** Every entry body of a stream, parsed, in stream order. */
export async function readStream<T>(redis: Redis, stream: string): Promise<T[]> {
  const entries = await redis.xrange(stream, '-', '+');
  return entries.map(([, fields]) => JSON.parse(fields[fields.indexOf(STREAM_FIELD) + 1] as string) as T);
}

export async function waitFor(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Condition not met within ${timeoutMs} ms.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
