/**
 * NOT YET RUN. This needs Postgres and Redis (docker compose -f docker-compose.dev.yml up -d, then
 * `npm run db:migrate -w @cex/db` and DATABASE_URL set), and it skips itself when either is missing. It was written
 * without a Docker daemon to try it against, so expect to fix small things the first time it runs.
 *
 * The whole write path, for real, in one process: the gateway's routes, a real EngineClient, the engine runner
 * reading engine.commands, the DB worker projecting engine.events into Postgres, then reads back through the API.
 * Redis database 12 is used and flushed; Postgres rows are created under a unique prefix and removed afterwards.
 * Not covered here: the WebSocket leg (market-data and ws-server) and crash recovery, which have their own suites.
 */
import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '@cex/config';
import { prisma } from '@cex/db';
import { createState, Ledger } from '../../../../engine/src/engine/index.js';
import { EngineRunner } from '../../../../engine/src/runner/index.js';
import { DbWorker } from '../../../../db-worker/src/worker.js';
import { PrismaStore } from '../../../../db-worker/src/store.js';
import { runReconciliation } from '../../../../db-worker/src/reconcile.js';
import { amt } from '../../../../engine/src/test-utils/harness.js';
import { EngineClient } from '../../services/engine-client.js';

process.env.NODE_ENV = 'test';

const BASE_URL = (process.env.REDIS_TEST_URL ?? 'redis://:cex_dev_redis@localhost:6379').replace(/\/\d+$/, '');
const REDIS_URL = `${BASE_URL}/12`;

async function reachable(): Promise<boolean> {
  const probe = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null, connectTimeout: 1000 });
  try {
    await probe.connect();
    await probe.ping();
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
}
const available = Boolean(process.env.DATABASE_URL) && (await reachable());
if (!available) console.warn('Postgres and Redis are not both reachable: skipping the full-flow integration test.');

const run = randomBytes(3).toString('hex').toUpperCase();
const BASE = `IT${run}`; // base asset and market prefix for this run
const MARKET = `${BASE}_USDT`;
const PASSWORD = 'correct-horse-battery';

async function waitFor(check: () => Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(!available)('gateway to engine to worker to Postgres', () => {
  const connections: Redis[] = [];
  const connect = (): Redis => { const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 }); connections.push(redis); return redis; };
  let app: FastifyInstance;
  let runner: EngineRunner;
  let worker: DbWorker;
  let engineClient: EngineClient;
  const state = createState({ balances: new Ledger() });
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};

  const call = (method: string, url: string, who?: string, payload?: unknown) =>
    app.inject({ method: method as 'GET', url: `/api/v1${url}`, ...(who ? { headers: { authorization: `Bearer ${tokens[who]}` } } : {}), ...(payload === undefined ? {} : { payload: payload as never }), remoteAddress: `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` });

  async function newUser(name: string, role: 'USER' | 'ADMIN' = 'USER'): Promise<void> {
    const email = `${name}-${run.toLowerCase()}@integration.test`;
    const signup = await call('POST', '/auth/signup', undefined, { email, password: PASSWORD });
    expect(signup.statusCode, signup.body).toBe(201);
    ids[name] = signup.json().user.id as string;
    if (role === 'ADMIN') await prisma.user.update({ where: { id: ids[name]! }, data: { role: 'ADMIN' } });
    const signin = await call('POST', '/auth/signin', undefined, { email, password: PASSWORD });
    expect(signin.statusCode, signin.body).toBe(200);
    tokens[name] = signin.json().accessToken as string;
  }

  const balance = async (who: string, asset: string): Promise<{ available: bigint; locked: bigint }> => {
    const rows = (await call('GET', '/balances', who)).json().balances as Array<{ asset: string; available: string; locked: string }>;
    const row = rows.find((b) => b.asset === asset);
    return { available: BigInt(row?.available ?? '0'), locked: BigInt(row?.locked ?? '0') };
  };
  const order = (who: string, body: Record<string, unknown>) => call('POST', '/order', who, { market: MARKET, ...body });
  const limit = (side: string, price: string, quantity: string, extra: Record<string, unknown> = {}) => ({ side, type: 'LIMIT', price: amt(price), quantity: amt(quantity), ...extra });

  beforeAll(async () => {
    const flush = connect();
    await flush.flushdb();
    for (const symbol of ['USDT', BASE]) await prisma.asset.upsert({ where: { symbol }, update: {}, create: { symbol, name: symbol } });

    const config = {
      NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL!, REDIS_URL, JWT_ACCESS_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64),
      ACCESS_TOKEN_TTL: '15m', REFRESH_TOKEN_TTL: '7d', CORS_ORIGINS: 'http://localhost:3000', API_PORT: 0, WS_PORT: 0, MAX_QUEUE_LEN: 10_000,
      ENGINE_DATA_DIR: '.', ENGINE_FSYNC_MS: 0, SNAPSHOT_EVERY_N: 100_000, SEED_FROM_DB: false, ENGINE_ASSERT: true, DEV_DEPOSIT_MAX: amt('1000000'),
      SEED_ADMIN_PASSWORD: 'x', NEXT_PUBLIC_API_URL: 'http://x', NEXT_PUBLIC_WS_URL: 'ws://x', LOG_LEVEL: 'silent',
    } as Config;

    runner = new EngineRunner(connect(), state, { blockMs: 50 });
    await runner.start();
    worker = new DbWorker(connect(), new PrismaStore(prisma), { blockMs: 50 });
    await worker.start();
    engineClient = new EngineClient(connect(), connect(), { maxQueueLen: 10_000, blockMs: 50, timeoutMs: 5000 });
    await engineClient.start();

    const { buildApp } = await import('../../index.js');
    app = await buildApp(config, { redis: connect(), engine: engineClient, logger: { info: () => undefined, warn: () => undefined } });

    await newUser('admin', 'ADMIN');
    for (const name of ['alice', 'bob', 'carol']) await newUser(name);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await engineClient?.stop();
    await worker?.stop();
    await runner?.stop();
    const emails = { endsWith: `-${run.toLowerCase()}@integration.test` };
    const users = (await prisma.user.findMany({ where: { email: emails }, select: { id: true } })).map((u) => u.id);
    await prisma.trade.deleteMany({ where: { market: MARKET } });
    await prisma.ledgerEntry.deleteMany({ where: { OR: [{ userId: { in: users } }, { asset: BASE }] } });
    await prisma.order.deleteMany({ where: { market: MARKET } });
    await prisma.balance.deleteMany({ where: { userId: { in: users } } });
    await prisma.deposit.deleteMany({ where: { userId: { in: users } } });
    await prisma.withdrawal.deleteMany({ where: { userId: { in: users } } });
    await prisma.refreshToken.deleteMany({ where: { userId: { in: users } } });
    await prisma.market.deleteMany({ where: { symbol: MARKET } });
    await prisma.asset.deleteMany({ where: { symbol: BASE } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
    for (const redis of connections) redis.disconnect();
  }, 60_000);

  it('an admin creates the market, users deposit, two orders trade, and every number agrees', async () => {
    const created = await call('POST', '/admin/markets', 'admin', {
      symbol: MARKET, baseAsset: BASE, quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1'), makerFeeBps: 8, takerFeeBps: 10,
    });
    expect(created.statusCode, created.body).toBe(201);
    expect((await call('GET', '/markets')).json().markets.map((m: { symbol: string }) => m.symbol)).toContain(MARKET);

    expect((await call('POST', '/wallet/deposit', 'alice', { asset: BASE, amount: amt('10') })).statusCode).toBe(201);
    expect((await call('POST', '/wallet/deposit', 'bob', { asset: 'USDT', amount: amt('5000') })).statusCode).toBe(201);
    await waitFor(async () => (await balance('bob', 'USDT')).available === BigInt(amt('5000')), 'the deposit to be projected');

    const sell = await order('alice', limit('SELL', '100', '2'));
    expect(sell.statusCode, sell.body).toBe(201);
    await waitFor(async () => (await call('GET', '/orders/open', 'alice')).json().orders.length === 1, 'the sell order to appear');
    expect((await balance('alice', BASE)).locked).toBe(BigInt(amt('2')));

    const buy = await order('bob', limit('BUY', '100', '2'));
    expect(buy.json()).toMatchObject({ status: 'FILLED', filledQuantity: amt('2') });
    await waitFor(async () => (await call('GET', '/trades/mine', 'bob')).json().trades.length === 1, 'the trade to be projected');
    await waitFor(async () => (await call('GET', '/orders/history', 'alice')).json().orders.length === 1, 'the filled order to be finished');

    const bobTrade = (await call('GET', '/trades/mine', 'bob')).json().trades[0];
    const aliceTrade = (await call('GET', '/trades/mine', 'alice')).json().trades[0];
    expect(bobTrade).toMatchObject({ price: amt('100'), quantity: amt('2'), side: 'BUY', role: 'TAKER' });
    expect(aliceTrade).toMatchObject({ side: 'SELL', role: 'MAKER' });
    expect(BigInt(bobTrade.fee)).toBeGreaterThan(0n);

    // Bob paid 200 USDT and received the base asset less a fee; Alice the reverse. Nothing is locked any more.
    expect(await balance('bob', 'USDT')).toEqual({ available: BigInt(amt('4800')), locked: 0n });
    expect((await balance('bob', BASE)).available).toBe(BigInt(amt('2')) - BigInt(bobTrade.fee));
    expect((await balance('alice', BASE)).locked).toBe(0n);
    expect((await balance('alice', 'USDT')).available).toBe(BigInt(amt('200')) - BigInt(aliceTrade.fee));

    const fees = (await call('GET', '/admin/fees', 'admin')).json().fees as Array<{ asset: string; total: string }>;
    expect(fees.find((f) => f.asset === BASE)!.total).toBe(bobTrade.fee);
    expect((await call('GET', `/trades?market=${MARKET}`)).json().trades).toHaveLength(1);
    expect((await call('GET', `/klines?market=${MARKET}&interval=1m`)).json().klines).toHaveLength(1);
  }, 60_000);

  it('Postgres and the engine reconcile to zero drift', async () => {
    await waitFor(async () => (await prisma.ledgerEntry.count({ where: { asset: BASE } })) > 0, 'ledger rows');
    const result = await runReconciliation({
      attempts: 5, delayMs: 300,
      read: async () => {
        const ledger = state.balances as Ledger;
        const mine = (await prisma.user.findMany({ where: { email: { endsWith: `-${run.toLowerCase()}@integration.test` } }, select: { id: true } })).map((u) => u.id);
        const balances = await prisma.balance.findMany({ where: { userId: { in: mine } }, include: { asset: { select: { symbol: true } } } });
        const snapshot = ledger.snapshot();
        // Only this run's accounts and assets: the dev database may hold other things.
        const own = new Set(mine);
        return {
          engine: { ...snapshot, accounts: snapshot.accounts.filter(([user, asset]) => own.has(user) || (user === snapshot.feeAccount && (asset === BASE || asset === 'USDT'))), deposited: snapshot.deposited, withdrawn: snapshot.withdrawn },
          engineSeq: state.seq,
          db: balances.map((row) => ({ userId: row.userId, asset: row.asset.symbol, available: row.available, locked: row.locked, lastEngineSeq: row.lastEngineSeq })),
          fees: (await prisma.ledgerEntry.groupBy({ by: ['asset'], where: { userId: 'system:fees', asset: { in: [BASE, 'USDT'] } }, _sum: { delta: true } })).map((r) => ({ asset: r.asset, total: r._sum.delta ?? 0n })),
        };
      },
    });
    expect(result.report.drift).toEqual([]);
    expect(result.report.feeDrift).toEqual([]);
  }, 60_000);

  describe('rejection codes reach the caller as 422 with the right code', () => {
    it.each([
      ['INVALID_TICK', limit('BUY', '100.005', '1')],
      ['INVALID_LOT', limit('BUY', '100', '1.0005')],
      ['BELOW_MIN_NOTIONAL', limit('BUY', '0.01', '0.001')],
      ['INVALID_FLAGS', limit('BUY', '100', '1', { postOnly: true, ioc: true })],
    ])('%s (checked at the gateway)', async (code, body) => {
      const response = await order('bob', body);
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe(code);
    });

    it('INSUFFICIENT_FUNDS (decided by the engine for an account the projection has not seen)', async () => {
      const response = await order('carol', limit('BUY', '100', '1'));
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('INSUFFICIENT_FUNDS');
    });

    it('POST_ONLY_WOULD_CROSS', async () => {
      await order('alice', limit('SELL', '120', '1'));
      await waitFor(async () => (await call('GET', '/orders/open', 'alice')).json().orders.length === 1, 'the resting order');
      const response = await order('bob', limit('BUY', '120', '1', { postOnly: true }));
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('POST_ONLY_WOULD_CROSS');
    });

    it('SELF_TRADE cancels the taker instead of trading with oneself', async () => {
      const response = await order('alice', limit('BUY', '120', '1'));
      expect(response.statusCode).toBe(201);
      expect(response.json().status).toBe('CANCELLED');
    });

    it('ORDER_NOT_FOUND, for an unknown order and for someone else\'s (NOT_OWNER looks the same)', async () => {
      const open = (await call('GET', '/orders/open', 'alice')).json().orders[0].orderId as string;
      for (const target of [open, '33333333-3333-4333-8333-333333333333']) {
        const response = await call('DELETE', `/order/${target}?market=${MARKET}`, 'bob');
        expect(response.statusCode).toBe(404);
        expect(response.json().error.code).toBe('ORDER_NOT_FOUND');
      }
    });

    it('MARKET_NOT_ACTIVE once the market is halted, while cancels still work, and again after resuming', async () => {
      expect((await call('POST', `/admin/markets/${MARKET}/halt`, 'admin')).statusCode).toBe(200);
      const refused = await order('bob', limit('BUY', '100', '1'));
      expect(refused.statusCode).toBe(422);
      expect(refused.json().error.code).toBe('MARKET_NOT_ACTIVE');
      const open = (await call('GET', '/orders/open', 'alice')).json().orders[0].orderId as string;
      expect((await call('DELETE', `/order/${open}`, 'alice')).statusCode).toBe(200);
      expect((await call('POST', `/admin/markets/${MARKET}/resume`, 'admin')).statusCode).toBe(200);
      expect((await order('bob', limit('BUY', '100', '1'))).statusCode).toBe(201);
    });
  });
});
