import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '@cex/db';
import type { Event } from '@cex/types';
import { toOperations } from './project.js';
import { PrismaStore } from './store.js';

/**
 * Runs the real SQL in PrismaStore against Postgres. Skipped unless DATABASE_URL is set (docker compose up,
 * then `npm run db:migrate -w @cex/db`). It uses its own users and a high engineSeq range and cleans up after.
 */
describe.skipIf(!process.env.DATABASE_URL)('PrismaStore (Postgres)', () => {
  const maker = 'dbw-it-maker';
  const taker = 'dbw-it-taker';
  const base = 8_000_000_000n;
  const at = 1_700_000_000_000;
  const seq = (n: number): string => (base + BigInt(n)).toString();
  const event = (n: number, type: Event['type'], data: Record<string, unknown>): Event => ({ engineSeq: seq(n), commandId: `c${n}`, type, ts: at, data });

  const events: Event[] = [
    event(1, 'ORDER_ACCEPTED', { orderId: 'dbw-it-o1', userId: maker, market: 'SOL_USDT', side: 'SELL', type: 'LIMIT', price: '1000', quantity: '5', quoteQuantity: null, clientOrderId: null, postOnly: false, ioc: false }),
    event(2, 'ORDER_PLACED', { orderId: 'dbw-it-o1', userId: maker, market: 'SOL_USDT', side: 'SELL', price: '1000', status: 'OPEN', filledQuantity: '0', remainingQuantity: '5' }),
    event(3, 'ORDER_ACCEPTED', { orderId: 'dbw-it-o2', userId: taker, market: 'SOL_USDT', side: 'BUY', type: 'LIMIT', price: '1000', quantity: '5', quoteQuantity: null, clientOrderId: null, postOnly: false, ioc: false }),
    event(4, 'TRADE', { market: 'SOL_USDT', price: '1000', quantity: '5', quoteAmount: '5000', makerOrderId: 'dbw-it-o1', takerOrderId: 'dbw-it-o2', makerUserId: maker, takerUserId: taker, takerSide: 'BUY' }),
    event(5, 'ORDER_UPDATED', { orderId: 'dbw-it-o1', userId: maker, market: 'SOL_USDT', status: 'FILLED', filledQuantity: '5', remainingQuantity: '0' }),
    event(6, 'BALANCE_UPDATED', { userId: taker, asset: 'SOL', available: '4', locked: '0', entries: [{ delta: '5', reason: 'TRADE', refId: 'dbw-it-o1:dbw-it-o2' }, { delta: '-1', reason: 'FEE', refId: 'dbw-it-o1:dbw-it-o2' }] }),
  ];

  const clean = async (): Promise<void> => {
    await prisma.trade.deleteMany({ where: { engineSeq: { gte: base } } });
    await prisma.ledgerEntry.deleteMany({ where: { engineSeq: { gte: base } } });
    await prisma.order.deleteMany({ where: { id: { startsWith: 'dbw-it-' } } });
    await prisma.balance.deleteMany({ where: { userId: { in: [maker, taker] } } });
    await prisma.user.deleteMany({ where: { id: { in: [maker, taker] } } });
  };

  beforeAll(async () => {
    await clean();
    await prisma.asset.upsert({ where: { symbol: 'SOL' }, update: {}, create: { symbol: 'SOL', name: 'Solana' } });
    for (const id of [maker, taker]) await prisma.user.create({ data: { id, email: `${id}@example.test`, passwordHash: 'x' } });
  });
  afterAll(async () => {
    await clean();
    await prisma.$disconnect();
  });

  it('writes orders, trades, fees, ledger and balances, and a second pass changes nothing', async () => {
    const store = new PrismaStore(prisma);
    const snapshot = async (): Promise<string> => JSON.stringify([
      await prisma.order.findMany({ where: { id: { startsWith: 'dbw-it-' } }, orderBy: { id: 'asc' } }),
      await prisma.trade.findMany({ where: { engineSeq: { gte: base } } }),
      await prisma.ledgerEntry.findMany({ where: { engineSeq: { gte: base } }, orderBy: { reason: 'asc' } }),
      await prisma.balance.findMany({ where: { userId: taker } }),
    ], (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));

    await store.apply(toOperations(events));
    const first = await snapshot();
    const orders = await prisma.order.findMany({ where: { id: { startsWith: 'dbw-it-' } }, orderBy: { id: 'asc' } });
    expect(orders.map((order) => [order.id, order.status, order.filledQuantity])).toEqual([['dbw-it-o1', 'FILLED', 5n], ['dbw-it-o2', 'NEW', 0n]]);
    const trade = await prisma.trade.findFirstOrThrow({ where: { engineSeq: base + 4n } });
    expect(trade.takerFee).toBe(1n);
    expect((await prisma.balance.findFirstOrThrow({ where: { userId: taker } })).available).toBe(4n);

    await store.apply(toOperations(events));
    expect(await snapshot()).toBe(first);

    // An older balance must not overwrite a newer one.
    await store.apply(toOperations([event(0, 'BALANCE_UPDATED', { userId: taker, asset: 'SOL', available: '99', locked: '0', entries: [] })]));
    expect((await prisma.balance.findFirstOrThrow({ where: { userId: taker } })).available).toBe(4n);
  });
});
