import RedisMock from 'ioredis-mock';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '@cex/config';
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
let app: FastifyInstance;
let engine: InProcessEngine;
let remote = 0;

beforeEach(async () => {
  engine = new InProcessEngine();
  await engine.run({
    type: 'MARKET_CONFIG',
    payload: { symbol: 'SOL_USDT', baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE' },
  });
  await engine.run({ type: 'DEPOSIT', userId: ALICE, payload: { asset: 'USDT', amount: amt('1000') } });
  const redis = new RedisMock();
  await redis.flushall();
  app = await buildApp(config, { prisma: {} as never, redis: redis as never, engine, repo: new MemoryTradingRepo(engine), logger: { info: () => undefined, warn: () => undefined } });
});
afterEach(async () => { await app.close(); });

const get = (url: string, token?: string) => app.inject({ method: 'GET', url, remoteAddress: `10.9.${(remote += 1) >> 8 & 255}.${remote & 255}`, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) });
const series = (line: string): string | undefined => new RegExp(`^${line.replace(/[{}"/:.]/g, '\\$&')} (\\S+)$`, 'm').exec(app.metricsRegistry.render())?.[1];

describe('gateway metrics', () => {
  it('counts requests by method, route template and status', async () => {
    const token = app.jwt.sign({ sub: ALICE, role: 'USER' } as never);
    await get('/api/v1/markets');
    await get('/api/v1/markets');
    await get('/api/v1/balances', token);
    await get('/api/v1/balances'); // no token: 401
    await app.inject({ method: 'POST', url: '/api/v1/order', headers: { authorization: `Bearer ${token}` }, remoteAddress: '10.9.200.1', payload: { market: 'SOL_USDT', side: 'BUY', type: 'LIMIT', price: amt('100.005'), quantity: amt('1') } }); // 422
    expect(series('http_requests_total{method="GET",route="/api/v1/markets",status="200"}')).toBe('2');
    expect(series('http_requests_total{method="GET",route="/api/v1/balances",status="200"}')).toBe('1');
    expect(series('http_requests_total{method="GET",route="/api/v1/balances",status="401"}')).toBe('1');
    expect(series('http_requests_total{method="POST",route="/api/v1/order",status="422"}')).toBe('1');
  });

  it('labels by the template, so ids and unknown paths cannot create endless series', async () => {
    const token = app.jwt.sign({ sub: ALICE, role: 'USER' } as never);
    for (let i = 0; i < 20; i += 1) await get(`/api/v1/order/00000000-0000-4000-8000-0000000000${String(10 + i)}`, token);
    for (let i = 0; i < 20; i += 1) await get(`/no/such/path/${i}`);
    const text = app.metricsRegistry.render();
    expect(series('http_requests_total{method="GET",route="/api/v1/order/:orderId",status="404"}')).toBe('20');
    expect(series('http_requests_total{method="GET",route="unmatched",status="404"}')).toBe('20');
    expect(text).not.toContain('0000000000');
    expect(text).not.toContain('/no/such/path');
    expect(text.split('\n').filter((l) => l.startsWith('http_requests_total{')).length).toBeLessThan(5);
  });

  it('times requests per route as a histogram', async () => {
    await get('/api/v1/markets');
    expect(series('http_request_duration_seconds_count{route="/api/v1/markets"}')).toBe('1');
    expect(Number(series('http_request_duration_seconds_sum{route="/api/v1/markets"}'))).toBeGreaterThanOrEqual(0);
    expect(app.metricsRegistry.render()).toMatch(/http_request_duration_seconds_bucket\{le="\+Inf",route="\/api\/v1\/markets"\} 1/);
  });

  it('reports how many requests are waiting on the engine', async () => {
    expect(series('gateway_engine_requests_waiting')).toBe('0');
    (engine as unknown as { waiting: number }).waiting = 7; // EngineClient exposes this; the stand-in has none
    expect(series('gateway_engine_requests_waiting')).toBe('7');
  });

  it('is not served on the public port', async () => {
    expect((await get('/metrics')).statusCode).toBe(404);
    expect((await get('/api/v1/metrics')).statusCode).toBe(404);
  });
});
