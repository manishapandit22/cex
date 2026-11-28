import type { Redis } from 'ioredis';
import { KEY } from '@cex/types';

/**
 * Fixed-window counter in Redis: the first hit in a window creates the key with its expiry, later hits only
 * count. Returns true while the caller is within `max` hits per window. Used where the key is not known until
 * after authentication (orders per user), which the route-level plugin cannot do before the handler.
 */
export async function withinLimit(redis: Redis, scope: string, id: string, max: number, windowMs: number): Promise<boolean> {
  const key = KEY.rl(scope, id);
  // One MULTI: the key is created with its expiry (if absent) and counted together, so it can never exist without a TTL.
  const results = await redis.multi().set(key, 0, 'PX', windowMs, 'NX').incr(key).exec();
  const count = Number(results?.[1]?.[1]);
  if (!Number.isFinite(count)) throw new Error('Rate limit counter unavailable.');
  return count <= max;
}
