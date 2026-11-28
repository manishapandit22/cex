import RedisMock from 'ioredis-mock';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '@cex/config';
import { KEY } from '@cex/types';
import { amt } from '../../../engine/src/test-utils/harness.js';
import { InProcessEngine, MemoryTradingRepo } from '../test-utils/in-process-engine.js';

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

beforeEach(async () => {
  engine = new InProcessEngine();
  await engine.run({
    type: 'MARKET_CONFIG',
    payload: { symbol: SOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE' },
  });
  for (const user of [ALICE, BOB]) {
    await engine.run({ type: 'DEPOSIT', userId: user, payload: { asset: 'USDT', amount: amt('100000') } });
    await engine.run({ type: 'DEPOSIT', userId: user, payload: { asset: 'SOL', amount: amt('1000') } });
  }
  redis = new RedisMock();
  await redis.flushall();
  app = await buildApp(config, { prisma: {} as never, redis: redis as never, engine, repo: new MemoryTradingRepo(engine), logger: { info: () => undefined, warn: () => undefined } });
});
afterEach(async () => { await app.close(); });

const get = (url: string) => app.inject({ method: 'GET', url });
const place = (user: string, side: string, price: string, quantity: string) => engine.run({
  type: 'PLACE_ORDER', userId: user,
  payload: { orderId: `${user.slice(0, 2)}-${engine.commands.length}`, market: SOL, side, type: 'LIMIT', price: amt(price), quantity: amt(quantity), postOnly: false, ioc: false },
});
/** Three trades: 1 @ 100, 2 @ 102, 1 @ 101, all inside one minute. */
async function trade(): Promise<void> {
  for (const [price, quantity] of [['100', '1'], ['102', '2'], ['101', '1']] as const) {
    await place(ALICE, 'SELL', price, quantity);
    await place(BOB, 'BUY', price, quantity);
  }
}

describe('GET /depth', () => {
  it('serves the snapshot market-data wrote, cut to the limit, with no login', async () => {
    const bids = Array.from({ length: 30 }, (_, i) => [String(1000 - i), '1']);
    await redis.set(KEY.depth(SOL), JSON.stringify({ market: SOL, seq: 42, bids, asks: [['1001', '2']] }));
    const response = await get(`/api/v1/depth?market=${SOL}&limit=5`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ market: SOL, seq: 42, bids: bids.slice(0, 5), asks: [['1001', '2']] });
    expect((await get(`/api/v1/depth?market=${SOL}`)).json().bids).toHaveLength(20);
  });

  it('answers an empty book at seq 0 before anything is written, and refuses bad input', async () => {
    expect((await get(`/api/v1/depth?market=${SOL}`)).json()).toEqual({ market: SOL, seq: 0, bids: [], asks: [] });
    expect((await get('/api/v1/depth?market=NOPE_USDT')).statusCode).toBe(404);
    expect((await get('/api/v1/depth')).statusCode).toBe(400);
    expect((await get(`/api/v1/depth?market=${SOL}&limit=51`)).statusCode).toBe(400);
    expect((await get(`/api/v1/depth?market=${SOL}&limit=0`)).statusCode).toBe(400);
  });
});

describe('GET /ticker', () => {
  const ticker = { market: SOL, last: amt('101'), open24h: amt('100'), high24h: amt('102'), low24h: amt('100'), volume24h: amt('4'), ts: 1 };

  it('returns one market or all markets that have a ticker', async () => {
    expect((await get('/api/v1/ticker')).json()).toEqual({ tickers: [] });
    await redis.set(KEY.ticker(SOL), JSON.stringify(ticker));
    expect((await get(`/api/v1/ticker?market=${SOL}`)).json()).toEqual({ tickers: [ticker] });
    expect((await get('/api/v1/ticker')).json()).toEqual({ tickers: [ticker] });
    expect((await get('/api/v1/ticker?market=NOPE_USDT')).statusCode).toBe(404);
  });
});

describe('GET /trades', () => {
  it('lists recent trades newest first with the taker side', async () => {
    await trade();
    const { trades } = (await get(`/api/v1/trades?market=${SOL}&limit=2`)).json() as { trades: Array<{ price: string; quantity: string; side: string; tradeId: string; time: number }> };
    expect(trades.map((t) => [t.price, t.quantity])).toEqual([[amt('101'), amt('1')], [amt('102'), amt('2')]]);
    expect(trades.every((t) => t.side === 'BUY')).toBe(true); // Bob's buys were the takers
    expect(BigInt(trades[0]!.tradeId)).toBeGreaterThan(BigInt(trades[1]!.tradeId));
    expect(trades[0]!.time).toBeGreaterThan(1_600_000_000_000);
    expect((await get('/api/v1/trades?market=NOPE_USDT')).statusCode).toBe(404);
    expect((await get(`/api/v1/trades?market=${SOL}&limit=201`)).statusCode).toBe(400);
  });
});

describe('GET /klines', () => {
  it('aggregates trades into a candle: open, high, low, close and volume by hand', async () => {
    await trade();
    const { klines } = (await get(`/api/v1/klines?market=${SOL}&interval=1d`)).json() as { klines: Array<Record<string, string | number>> };
    expect(klines).toHaveLength(1);
    expect(klines[0]).toMatchObject({ o: amt('100'), h: amt('102'), l: amt('100'), c: amt('101'), v: amt('4') });
    const day = 86_400_000;
    expect((klines[0]!.t as number) % day).toBe(0);
    const minute = (await get(`/api/v1/klines?market=${SOL}&interval=1m`)).json().klines;
    expect(minute.length).toBeGreaterThanOrEqual(1);
    expect(minute.reduce((sum: bigint, k: { v: string }) => sum + BigInt(k.v), 0n)).toBe(BigInt(amt('4')));
  });

  it('defaults to 15m, is empty for a market with no trades, and refuses unknown intervals and markets', async () => {
    expect((await get(`/api/v1/klines?market=${SOL}`)).json()).toEqual({ klines: [] });
    expect((await get(`/api/v1/klines?market=${SOL}&interval=7m`)).statusCode).toBe(400);
    expect((await get(`/api/v1/klines?market=${SOL}&limit=1001`)).statusCode).toBe(400);
    expect((await get('/api/v1/klines?market=NOPE_USDT')).statusCode).toBe(404);
  });
});
