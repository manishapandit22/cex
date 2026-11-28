import RedisMock from 'ioredis-mock';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '@cex/config';
import { KEY } from '@cex/types';
import { amt } from '../../../engine/src/test-utils/harness.js';
import { InProcessEngine, MemoryTradingRepo } from '../test-utils/in-process-engine.js';
import { MarketConfigCache } from '../services/market-config-cache.js';
import { uuidv7 } from '../util/uuidv7.js';

process.env.NODE_ENV = 'test';
const { buildApp } = await import('../index.js');

const config = {
  NODE_ENV: 'test', DATABASE_URL: 'postgresql://x', REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64),
  ACCESS_TOKEN_TTL: '15m', REFRESH_TOKEN_TTL: '7d', CORS_ORIGINS: 'http://localhost:3000',
  API_PORT: 4000, WS_PORT: 8080, MAX_QUEUE_LEN: 1, ENGINE_DATA_DIR: '.', ENGINE_FSYNC_MS: 0, SNAPSHOT_EVERY_N: 1,
  SEED_FROM_DB: true, ENGINE_ASSERT: false, DEV_DEPOSIT_MAX: '1', SEED_ADMIN_PASSWORD: 'x',
  NEXT_PUBLIC_API_URL: 'http://localhost:4000', NEXT_PUBLIC_WS_URL: 'ws://localhost:8080', LOG_LEVEL: 'silent',
} as Config;

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const SOL = 'SOL_USDT';

let app: FastifyInstance;
let engine: InProcessEngine;
let redis: InstanceType<typeof RedisMock>;
let logs: Array<{ level: string; fields: Record<string, unknown>; message: string }>;

async function boot(): Promise<void> {
  engine = new InProcessEngine();
  await engine.run({
    type: 'MARKET_CONFIG',
    payload: { symbol: SOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE' },
  });
  for (const user of [ALICE, BOB]) {
    await engine.run({ type: 'DEPOSIT', userId: user, payload: { asset: 'USDT', amount: amt('10000') } });
    await engine.run({ type: 'DEPOSIT', userId: user, payload: { asset: 'SOL', amount: amt('100') } });
  }
  redis = new RedisMock();
  await redis.flushall();
  logs = [];
  const logger = {
    info: (fields: Record<string, unknown>, message: string) => logs.push({ level: 'info', fields, message }),
    warn: (fields: Record<string, unknown>, message: string) => logs.push({ level: 'warn', fields, message }),
  };
  app = await buildApp(config, { prisma: {} as never, redis: redis as never, engine, repo: new MemoryTradingRepo(engine), logger });
}

const token = (sub: string, role = 'USER'): string => app.jwt.sign({ sub, role } as never);
const as = (user: string) => ({ authorization: `Bearer ${token(user)}` });
const order = (user: string, body: Record<string, unknown>, remoteAddress = '10.0.0.1') =>
  app.inject({ method: 'POST', url: '/api/v1/order', headers: as(user), payload: body as never, remoteAddress });
const get = (url: string, user = ALICE) => app.inject({ method: 'GET', url, headers: as(user) });
const limit = (side: 'BUY' | 'SELL', price: string, quantity: string, extra: Record<string, unknown> = {}) =>
  ({ market: SOL, side, type: 'LIMIT', price: amt(price), quantity: amt(quantity), ...extra });

beforeEach(boot);
afterEach(async () => { await app.close(); });

describe('POST /order validation and rejections', () => {
  it('answers 400 with field errors for invalid payloads', async () => {
    const bad: unknown[] = [
      {},
      { ...limit('BUY', '100', '1'), side: 'UP' },
      { ...limit('BUY', '100', '1'), price: 'abc' },
      { ...limit('BUY', '100', '1'), price: '-5' },
      { ...limit('BUY', '100', '1'), market: 'sol/usdt' },
      { ...limit('BUY', '100', '1'), clientOrderId: 'has space' },
      { ...limit('BUY', '100', '1'), userId: ALICE },
    ];
    for (const body of bad) {
      const response = await order(ALICE, body as Record<string, unknown>);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(response.json().error.code).toBe('VALIDATION_ERROR');
    }
    const fields = (await order(ALICE, { ...limit('BUY', '100', '1'), side: 'UP' })).json().error.details.fieldErrors;
    expect(Object.keys(fields)).toEqual(['side']);
    expect(engine.commands.filter((c) => c.type === 'PLACE_ORDER')).toHaveLength(0);
  });

  it('answers 401 without a valid token on every protected route', async () => {
    const calls: Array<[string, string]> = [
      ['POST', '/api/v1/order'], ['GET', `/api/v1/order/${uuidv7()}`], ['DELETE', `/api/v1/order/${uuidv7()}`],
      ['GET', '/api/v1/orders/open'], ['GET', '/api/v1/orders/history'], ['GET', '/api/v1/trades/mine'], ['GET', '/api/v1/balances'],
    ];
    for (const [method, url] of calls) {
      const response = await app.inject({ method: method as 'GET', url });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
      const forged = await app.inject({ method: method as 'GET', url, headers: { authorization: 'Bearer not.a.token' } });
      expect(forged.statusCode).toBe(401);
    }
  });

  it('answers 422 INVALID_TICK / INVALID_LOT / BELOW_MIN_NOTIONAL / INVALID_FLAGS before the engine is asked', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...limit('BUY', '100', '1'), price: amt('100.005') }, 'INVALID_TICK'],
      [{ ...limit('BUY', '100', '1'), quantity: amt('1.0005') }, 'INVALID_LOT'],
      [limit('BUY', '0.01', '0.001'), 'BELOW_MIN_NOTIONAL'],
      [{ ...limit('BUY', '100', '1'), postOnly: true, ioc: true }, 'INVALID_FLAGS'],
      [{ market: SOL, side: 'BUY', type: 'MARKET', quantity: amt('1') }, 'INVALID_FLAGS'],
      [{ market: SOL, side: 'SELL', type: 'MARKET', quantity: amt('1'), postOnly: true }, 'INVALID_FLAGS'],
    ];
    for (const [body, code] of cases) {
      const response = await order(ALICE, body);
      expect(response.statusCode, code).toBe(422);
      expect(response.json().error.code).toBe(code);
    }
    expect(engine.commands.filter((c) => c.type === 'PLACE_ORDER')).toHaveLength(0);
  });

  it('answers 422 MARKET_NOT_ACTIVE for an unknown or halted market', async () => {
    const unknown = await order(ALICE, { ...limit('BUY', '100', '1'), market: 'DOGE_USDT' });
    expect(unknown.json().error.code).toBe('MARKET_NOT_ACTIVE');
    await engine.run({ type: 'HALT_MARKET', payload: { market: SOL } });
    await app.marketConfig.refresh();
    // The cache reads the projection's view; make the repo report the halt.
    engine.state.markets.get(SOL)!.config.status = 'HALTED' as never;
    await app.marketConfig.refresh();
    const halted = await order(ALICE, limit('BUY', '100', '1'));
    expect(halted.statusCode).toBe(422);
    expect(halted.json().error.code).toBe('MARKET_NOT_ACTIVE');
  });

  it('answers 422 INSUFFICIENT_FUNDS from the projection, and from the engine when no balance is projected yet', async () => {
    const advisory = await order(ALICE, limit('BUY', '100', '1000')); // 100,000 USDT against 10,000
    expect(advisory.statusCode).toBe(422);
    expect(advisory.json().error).toMatchObject({ code: 'INSUFFICIENT_FUNDS', details: { asset: 'USDT' } });
    expect(engine.commands.filter((c) => c.type === 'PLACE_ORDER')).toHaveLength(0);

    const stranger = '33333333-3333-4333-8333-333333333333'; // no balance row at all
    const fromEngine = await order(stranger, limit('BUY', '100', '1'));
    expect(fromEngine.statusCode).toBe(422);
    expect(fromEngine.json().error.code).toBe('INSUFFICIENT_FUNDS');
    expect(engine.commands.filter((c) => c.type === 'PLACE_ORDER')).toHaveLength(1);
  });

  it('returns the same orderId for a repeated clientOrderId', async () => {
    const body = limit('BUY', '100', '1', { clientOrderId: 'bot-0001' });
    const first = await order(ALICE, body);
    const second = await order(ALICE, body);
    expect(first.statusCode).toBe(201);
    expect(second.json().orderId).toBe(first.json().orderId);
    expect((await get('/api/v1/orders/open')).json().orders).toHaveLength(1);
  });

  it('answers 202 PENDING when the engine is slow, and the order still lands', async () => {
    engine.mode = 'pending';
    const response = await order(ALICE, limit('BUY', '100', '1'));
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ status: 'PENDING', orderId: expect.any(String) });
    expect((await get('/api/v1/orders/open')).json().orders).toHaveLength(1);
  });

  it('answers 429 on the 21st order request within a second, per user', async () => {
    for (let i = 0; i < 20; i += 1) expect((await order(ALICE, limit('BUY', '100', '0.1'))).statusCode).toBe(201);
    const blocked = await order(ALICE, limit('BUY', '100', '0.1'));
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');
    expect((await order(BOB, limit('BUY', '100', '0.1'))).statusCode).toBe(201); // another user is unaffected
  });

  it('answers 429 once one IP sends more than 100 requests in a second', async () => {
    let blocked = 0;
    for (let i = 0; i < 105; i += 1) {
      const response = await app.inject({ method: 'GET', url: '/api/v1/markets', remoteAddress: '10.9.9.9' });
      if (response.statusCode === 429) blocked += 1;
    }
    expect(blocked).toBe(5);
    expect((await app.inject({ method: 'GET', url: '/api/v1/markets', remoteAddress: '10.9.9.10' })).statusCode).toBe(200);
  });
});

describe('when Postgres is unreachable, trading carries on', () => {
  /** The same repo, but every read fails the way a dead database would. */
  async function bootWithDeadDatabase(): Promise<FastifyInstance> {
    const live = new MemoryTradingRepo(engine);
    const dead = new Proxy(live, {
      get: (target, key: keyof MemoryTradingRepo) => (key === 'markets' ? target.markets.bind(target) : async () => { throw new Error('connection refused'); }),
    });
    await app.close();
    const r = new RedisMock();
    await r.flushall();
    app = await buildApp(config, { prisma: {} as never, redis: r as never, engine, repo: dead as never, logger: { info: () => undefined, warn: () => undefined } });
    return app;
  }

  it('an order is still placed: the advisory balance check is skipped and the engine decides', async () => {
    await bootWithDeadDatabase();
    const placed = await order(ALICE, limit('BUY', '100', '1'));
    expect(placed.statusCode, placed.body).toBe(201);
    expect(engine.state.markets.get(SOL)!.book.size).toBe(1);
    // The engine's own check still stops an order nobody can pay for.
    const broke = await order(ALICE, limit('BUY', '100', '1000'));
    expect(broke.statusCode).toBe(422);
    expect(broke.json().error.code).toBe('INSUFFICIENT_FUNDS');
  });

  it('a cancel works when the client names the market, and says what to do when it does not', async () => {
    const placed = await order(ALICE, limit('BUY', '100', '1'));
    const orderId = placed.json().orderId as string;
    await bootWithDeadDatabase();
    const blind = await app.inject({ method: 'DELETE', url: `/api/v1/order/${orderId}`, headers: as(ALICE), remoteAddress: '10.8.0.1' });
    expect(blind.statusCode).toBe(503);
    expect(blind.json().error.code).toBe('SERVICE_UNAVAILABLE');
    expect(engine.state.markets.get(SOL)!.book.size).toBe(1); // nothing was cancelled on a guess
    const withMarket = await app.inject({ method: 'DELETE', url: `/api/v1/order/${orderId}?market=${SOL}`, headers: as(ALICE), remoteAddress: '10.8.0.2' });
    expect(withMarket.statusCode).toBe(200);
    expect(engine.state.markets.get(SOL)!.book.size).toBe(0);
  });

  it('a cancel by someone else is still refused by the engine when the database cannot help', async () => {
    const orderId = (await order(ALICE, limit('BUY', '100', '1'))).json().orderId as string;
    await bootWithDeadDatabase();
    const response = await app.inject({ method: 'DELETE', url: `/api/v1/order/${orderId}?market=${SOL}`, headers: as(BOB), remoteAddress: '10.8.0.3' });
    expect(response.statusCode).toBe(404);
    expect(engine.state.markets.get(SOL)!.book.size).toBe(1);
  });
});

describe('rate limits are configurable', () => {
  async function bootWith(overrides: Partial<Config>): Promise<FastifyInstance> {
    const e = new InProcessEngine();
    await e.run({
      type: 'MARKET_CONFIG',
      payload: { symbol: SOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE' },
    });
    await e.run({ type: 'DEPOSIT', userId: ALICE, payload: { asset: 'USDT', amount: amt('100000') } });
    const r = new RedisMock();
    await r.flushall();
    return buildApp({ ...config, ...overrides } as Config, { prisma: {} as never, redis: r as never, engine: e, repo: new MemoryTradingRepo(e), logger: { info: () => undefined, warn: () => undefined } });
  }

  it('RATE_LIMIT_IP_PER_SEC raises the per-address limit, which is what lets a single load generator through', async () => {
    const wide = await bootWith({ RATE_LIMIT_IP_PER_SEC: 500 });
    let blocked = 0;
    for (let i = 0; i < 300; i += 1) if ((await wide.inject({ method: 'GET', url: '/api/v1/markets', remoteAddress: '10.5.5.5' })).statusCode === 429) blocked += 1;
    expect(blocked).toBe(0);
    await wide.close();
    const narrow = await bootWith({ RATE_LIMIT_IP_PER_SEC: 10 });
    blocked = 0;
    for (let i = 0; i < 25; i += 1) if ((await narrow.inject({ method: 'GET', url: '/api/v1/markets', remoteAddress: '10.5.5.6' })).statusCode === 429) blocked += 1;
    expect(blocked).toBe(15);
    await narrow.close();
  });

  it('RATE_LIMIT_ORDERS_PER_SEC changes how many orders one user may send per second', async () => {
    const tight = await bootWith({ RATE_LIMIT_ORDERS_PER_SEC: 3 });
    const token = tight.jwt.sign({ sub: ALICE, role: 'USER' } as never);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      statuses.push((await tight.inject({ method: 'POST', url: '/api/v1/order', headers: { authorization: `Bearer ${token}` }, remoteAddress: `10.6.0.${i + 1}`, payload: limit('BUY', '100', '0.1') as never })).statusCode);
    }
    expect(statuses).toEqual([201, 201, 201, 429, 429]);
    await tight.close();
  });
});

describe('order lifecycle', () => {
  it('sign-in aside: deposit, place, see it open, cancel, balance unlocked', async () => {
    const before = (await get('/api/v1/balances')).json().balances as Array<{ asset: string; available: string; locked: string }>;
    expect(before).toContainEqual({ asset: 'USDT', available: amt('10000'), locked: '0' });

    const placed = await order(ALICE, limit('BUY', '100', '2'));
    expect(placed.statusCode).toBe(201);
    expect(placed.json()).toMatchObject({ status: 'OPEN', filledQuantity: '0' });
    const orderId = placed.json().orderId as string;

    const open = (await get('/api/v1/orders/open')).json().orders;
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ orderId, market: SOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('2'), status: 'OPEN' });
    expect(await get('/api/v1/balances').then((r) => r.json().balances)).toContainEqual({ asset: 'USDT', available: amt('9800'), locked: amt('200') });
    expect((await get(`/api/v1/order/${orderId}`)).json()).toMatchObject({ orderId, status: 'OPEN' });

    const cancelled = await app.inject({ method: 'DELETE', url: `/api/v1/order/${orderId}`, headers: as(ALICE) });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ orderId, status: 'CANCELLED' });

    expect((await get('/api/v1/orders/open')).json().orders).toEqual([]);
    expect(await get('/api/v1/balances').then((r) => r.json().balances)).toContainEqual({ asset: 'USDT', available: amt('10000'), locked: '0' });
    const history = (await get('/api/v1/orders/history')).json();
    expect(history.orders.map((o: { orderId: string; status: string }) => [o.orderId, o.status])).toEqual([[orderId, 'CANCELLED']]);
    expect(history.nextCursor).toBeNull();
  });

  it('cancels an order the projection has not seen yet when the client names the market', async () => {
    const placed = await order(ALICE, limit('BUY', '100', '1'));
    const orderId = placed.json().orderId as string;
    engine.store.orders.clear(); // as if the DB worker had not caught up
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/order/${orderId}`, headers: as(ALICE) })).statusCode).toBe(404);
    const withHint = await app.inject({ method: 'DELETE', url: `/api/v1/order/${orderId}?market=${SOL}`, headers: as(ALICE) });
    expect(withHint.statusCode).toBe(200);
    expect(withHint.json().status).toBe('CANCELLED');
  });

  it("another user's order cannot be read or cancelled, and looks as if it does not exist", async () => {
    const orderId = (await order(ALICE, limit('BUY', '100', '1'))).json().orderId as string;
    expect((await get(`/api/v1/order/${orderId}`, BOB)).statusCode).toBe(404);
    const known = await app.inject({ method: 'DELETE', url: `/api/v1/order/${orderId}`, headers: as(BOB) });
    expect(known.statusCode).toBe(404);
    // Even when the projection cannot tell, the engine's NOT_OWNER is reported as not found.
    engine.store.orders.clear();
    const viaEngine = await app.inject({ method: 'DELETE', url: `/api/v1/order/${orderId}?market=${SOL}`, headers: as(BOB) });
    expect(viaEngine.statusCode).toBe(404);
    expect(viaEngine.json().error.code).toBe('ORDER_NOT_FOUND');
    expect((await get('/api/v1/orders/open')).json().orders).toHaveLength(0); // projection was cleared; engine still holds it
    expect(engine.state.markets.get(SOL)!.book.size).toBe(1); // and the order was not cancelled
  });

  it('matches orders and reports own trades with side, role, fee and order id', async () => {
    await order(ALICE, limit('SELL', '100', '2')); // maker
    const taker = await order(BOB, limit('BUY', '100', '2')); // taker, fills fully
    expect(taker.json()).toMatchObject({ status: 'FILLED', filledQuantity: amt('2') });

    const bobTrades = (await get('/api/v1/trades/mine', BOB)).json();
    expect(bobTrades.trades).toHaveLength(1);
    expect(bobTrades.trades[0]).toMatchObject({ market: SOL, price: amt('100'), quantity: amt('2'), side: 'BUY', role: 'TAKER', orderId: taker.json().orderId });
    const aliceTrades = (await get('/api/v1/trades/mine', ALICE)).json();
    expect(aliceTrades.trades[0]).toMatchObject({ side: 'SELL', role: 'MAKER' });
    expect(BigInt(bobTrades.trades[0].fee)).toBeGreaterThan(0n);
    expect(BigInt(aliceTrades.trades[0].fee)).toBeGreaterThan(0n);
    expect((await get('/api/v1/orders/history', BOB)).json().orders[0]).toMatchObject({ status: 'FILLED', filledQuantity: amt('2') });
  });
});

describe('history filters', () => {
  async function seed(): Promise<{ sellId: string; buyId: string }> {
    await order(ALICE, limit('SELL', '120', '1')); // rests, then is cancelled
    const sellId = (await get('/api/v1/orders/open')).json().orders[0].orderId as string;
    await app.inject({ method: 'DELETE', url: `/api/v1/order/${sellId}`, headers: as(ALICE) });
    const buyId = (await order(ALICE, limit('BUY', '90', '1'))).json().orderId as string;
    await app.inject({ method: 'DELETE', url: `/api/v1/order/${buyId}`, headers: as(ALICE) });
    await order(ALICE, limit('SELL', '100', '1')); // fills against Bob
    await order(BOB, limit('BUY', '100', '1'));
    return { sellId, buyId };
  }
  const ids = (response: { json(): { orders: Array<{ orderId: string }> } }): string[] => response.json().orders.map((o) => o.orderId);

  it('filters finished orders by side, status and market, and they combine', async () => {
    const { sellId, buyId } = await seed();
    expect(ids(await get('/api/v1/orders/history?side=SELL&status=CANCELLED'))).toEqual([sellId]);
    expect(ids(await get('/api/v1/orders/history?side=BUY&status=CANCELLED'))).toEqual([buyId]);
    expect((await get('/api/v1/orders/history?status=FILLED')).json().orders).toHaveLength(1);
    expect((await get('/api/v1/orders/history')).json().orders).toHaveLength(3);
    expect((await get('/api/v1/orders/history?market=ETH_USDT')).json().orders).toEqual([]);
    expect((await get(`/api/v1/orders/history?market=${SOL}&side=SELL`)).json().orders).toHaveLength(2);
  });

  it('filters by creation time, inclusive at both ends, and the cursor still pages through a filtered list', async () => {
    await seed();
    const inside = '/api/v1/orders/history?from=2023-11-14T22:13:00.000Z&to=2023-11-14T22:14:00.000Z';
    expect((await get(inside)).json().orders).toHaveLength(3);
    expect((await get('/api/v1/orders/history?from=2024-01-01T00:00:00.000Z')).json().orders).toEqual([]);
    expect((await get('/api/v1/orders/history?to=2023-01-01T00:00:00.000Z')).json().orders).toEqual([]);
    const first = (await get(`${inside}&limit=2`)).json();
    expect(first.orders).toHaveLength(2);
    const second = (await get(`${inside}&limit=2&cursor=${first.nextCursor}`)).json();
    expect(second.orders).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
  });

  it('filters own trades by the user\'s side and by time', async () => {
    await seed();
    expect((await get('/api/v1/trades/mine?side=SELL')).json().trades).toHaveLength(1); // Alice sold (as maker)
    expect((await get('/api/v1/trades/mine?side=BUY')).json().trades).toEqual([]);
    expect((await get('/api/v1/trades/mine?side=BUY', BOB)).json().trades).toHaveLength(1); // Bob bought (as taker)
    expect((await get('/api/v1/trades/mine?side=SELL', BOB)).json().trades).toEqual([]);
    expect((await get('/api/v1/trades/mine?from=2024-01-01T00:00:00.000Z')).json().trades).toEqual([]);
    expect((await get('/api/v1/trades/mine?from=2023-11-14T22:13:00.000Z&to=2023-11-14T22:14:00.000Z')).json().trades).toHaveLength(1);
  });

  it('refuses values it cannot filter on', async () => {
    for (const query of ['status=OPEN', 'status=NOPE', 'side=UP', 'from=yesterday', 'to=2023-11-14', 'from=']) {
      expect((await get(`/api/v1/orders/history?${query}`)).statusCode, query).toBe(400);
    }
    expect((await get('/api/v1/trades/mine?status=FILLED')).statusCode).toBe(400); // not a trade filter
  });
});

describe('pagination', () => {
  it('pages order history newest first with an opaque cursor, and refuses a bad one', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const id = (await order(ALICE, limit('BUY', '100', '1'))).json().orderId as string;
      ids.push(id);
      await app.inject({ method: 'DELETE', url: `/api/v1/order/${id}`, headers: as(ALICE) });
    }
    const first = (await get('/api/v1/orders/history?limit=2')).json();
    expect(first.orders).toHaveLength(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = (await get(`/api/v1/orders/history?limit=2&cursor=${first.nextCursor}`)).json();
    const third = (await get(`/api/v1/orders/history?limit=2&cursor=${second.nextCursor}`)).json();
    expect(third.nextCursor).toBeNull();
    const seen = [...first.orders, ...second.orders, ...third.orders].map((o: { orderId: string }) => o.orderId);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect([...seen].sort().reverse()).toEqual(seen);
    expect((await get('/api/v1/orders/history?cursor=%25%25')).statusCode).toBe(400);
    expect((await get('/api/v1/orders/history?limit=201')).statusCode).toBe(400);
    expect((await get('/api/v1/orders/history?limit=0')).statusCode).toBe(400);
  });

  it('pages own trades', async () => {
    for (let i = 0; i < 3; i += 1) {
      await order(ALICE, limit('SELL', '100', '1'));
      await order(BOB, limit('BUY', '100', '1'));
    }
    const first = (await get('/api/v1/trades/mine?limit=2', BOB)).json();
    expect(first.trades).toHaveLength(2);
    const second = (await get(`/api/v1/trades/mine?limit=2&cursor=${first.nextCursor}`, BOB)).json();
    expect(second.trades).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    const ids = [...first.trades, ...second.trades].map((t: { tradeId: string }) => BigInt(t.tradeId));
    expect(ids[0]! > ids[1]! && ids[1]! > ids[2]!).toBe(true);
  });
});

describe('markets and caching', () => {
  it('lists markets and mirrors them into Redis, refreshing on change', async () => {
    const markets = (await app.inject({ method: 'GET', url: '/api/v1/markets' })).json().markets;
    expect(markets).toEqual([expect.objectContaining({ symbol: SOL, tickSize: amt('0.01'), status: 'ACTIVE' })]);
    expect(JSON.parse((await redis.get(KEY.marketCfg(SOL)))!)).toMatchObject({ symbol: SOL, tickSize: amt('0.01') });

    engine.state.markets.get(SOL)!.config.makerFeeBps = 5;
    await app.marketConfig.refresh();
    expect(JSON.parse((await redis.get(KEY.marketCfg(SOL)))!).makerFeeBps).toBe(5);

    engine.state.markets.delete(SOL);
    await app.marketConfig.refresh();
    expect(await redis.get(KEY.marketCfg(SOL))).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/api/v1/markets' })).json().markets).toEqual([]);
  });

  it('can be built and refreshed on its own', async () => {
    const cache = new MarketConfigCache(new MemoryTradingRepo(engine), redis as never);
    await cache.load();
    expect(cache.get(SOL)?.lotSize).toBe(BigInt(amt('0.001')));
    expect(cache.get('NOPE_USDT')).toBeUndefined();
  });
});

describe('request logging', () => {
  it('logs every request with its id, and warns above 200 ms', async () => {
    const fast = await get('/api/v1/balances');
    expect(fast.headers['x-request-id']).toEqual(expect.any(String));
    const fastLog = logs.find((entry) => entry.fields.requestId === fast.headers['x-request-id'])!;
    expect(fastLog).toMatchObject({ level: 'info', fields: { method: 'GET', url: '/api/v1/balances', statusCode: 200 } });

    engine.delayMs = 250;
    const slow = await order(ALICE, limit('BUY', '100', '1'));
    const slowLog = logs.find((entry) => entry.fields.requestId === slow.headers['x-request-id'])!;
    expect(slowLog).toMatchObject({ level: 'warn', message: 'Slow request', fields: { method: 'POST', url: '/api/v1/order' } });
    expect(slowLog.fields.ms).toBeGreaterThanOrEqual(200);
  });
});

describe('uuidv7', () => {
  it('is a version 7 UUID that sorts by creation time', () => {
    const early = uuidv7(1_700_000_000_000);
    const late = uuidv7(1_700_000_001_000);
    expect(early).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(early < late).toBe(true);
    expect(parseInt(early.replace(/-/g, '').slice(0, 12), 16)).toBe(1_700_000_000_000);
  });
});
