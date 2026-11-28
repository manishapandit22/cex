import type { Redis } from 'ioredis';
import type { PrismaClient } from '@cex/db';
import { GROUP, STREAM } from '@cex/types';

/**
 * Disaster recovery: empties the projection tables and rewinds the `dbw` group to the start of
 * engine.events, so a running worker rebuilds everything the stream still retains (7 days).
 * Stop the worker first. Older history would have to come from the engine journal, which this does not read.
 */
export async function rebuildProjection(prisma: PrismaClient, redis: Redis): Promise<void> {
  await prisma.$transaction([
    prisma.ledgerEntry.deleteMany(),
    prisma.trade.deleteMany(),
    prisma.order.deleteMany(),
    prisma.balance.deleteMany(),
  ]);
  await redis.xgroup('SETID', STREAM.EVENTS, GROUP.DBW, '0');
}
