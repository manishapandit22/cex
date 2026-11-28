import RedisMock from 'ioredis-mock';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { Config } from '@cex/config';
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

/** Section 6.1 of cex.md, endpoint by endpoint. */
const SECTION_6_1: Array<[method: string, path: string]> = [
  ['get', '/healthz'], ['post', '/auth/signup'], ['post', '/auth/signin'], ['post', '/auth/refresh'], ['post', '/auth/signout'],
  ['get', '/markets'], ['post', '/order'], ['get', '/order/{orderId}'], ['delete', '/order/{orderId}'],
  ['get', '/orders/open'], ['get', '/orders/history'], ['get', '/trades/mine'],
  ['get', '/depth'], ['get', '/trades'], ['get', '/klines'], ['get', '/ticker'],
  ['get', '/balances'],
  ['post', '/wallet/deposit'], ['post', '/wallet/withdraw'], ['get', '/wallet/history'],
  ['post', '/admin/markets'], ['patch', '/admin/markets'], ['post', '/admin/markets/{symbol}/halt'], ['post', '/admin/markets/{symbol}/resume'],
  ['post', '/admin/withdrawals/{id}/approve'], ['post', '/admin/withdrawals/{id}/reject'], ['get', '/admin/fees'],
];

/** Not built yet. When one is built it must be documented and removed from this list, or the test below fails. */
const NOT_YET_BUILT: Array<[string, string]> = [
  ['get', '/depth'], ['get', '/trades'], ['get', '/klines'], ['get', '/ticker'], // Phase 12 step 7, gateway public reads
  ['post', '/wallet/deposit'], ['post', '/wallet/withdraw'], ['get', '/wallet/history'], // Phase 14
  ['post', '/admin/markets'], ['patch', '/admin/markets'], ['post', '/admin/markets/{symbol}/halt'], ['post', '/admin/markets/{symbol}/resume'],
  ['post', '/admin/withdrawals/{id}/approve'], ['post', '/admin/withdrawals/{id}/reject'], ['get', '/admin/fees'],
];

let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

async function boot(): Promise<FastifyInstance> {
  app = await buildApp(config, {
    prisma: {} as never, redis: new RedisMock() as never, engine: new InProcessEngine(), repo: new MemoryTradingRepo(new InProcessEngine()),
    logger: { info: () => undefined, warn: () => undefined },
  });
  return app;
}

type Operation = { parameters: Array<{ name: string; in: string; required: boolean }>; responses: Record<string, { content?: unknown }>; requestBody?: { content: { 'application/json': { schema: { required?: string[]; properties: Record<string, { pattern?: string; type?: string }>; additionalProperties?: boolean } } } }; security?: unknown };
type Doc = { openapi: string; paths: Record<string, Record<string, Operation>> };

async function document(): Promise<Doc> {
  const server = await boot();
  const response = await server.inject({ method: 'GET', url: '/docs' });
  expect(response.statusCode).toBe(200);
  const doc = response.json() as Doc;
  // Documented paths carry the /api/v1 prefix; Section 6.1 is relative to it.
  return { ...doc, paths: Object.fromEntries(Object.entries(doc.paths).map(([path, ops]) => [path.replace('/api/v1', ''), ops])) };
}

describe('OpenAPI document', () => {
  it('covers every Section 6.1 endpoint that is built, and nothing that is not', async () => {
    const doc = await document();
    const pending = new Set(NOT_YET_BUILT.map(([method, path]) => `${method} ${path}`));
    const documented = new Set(Object.entries(doc.paths).flatMap(([path, ops]) => Object.keys(ops).map((method) => `${method} ${path}`)));
    for (const [method, path] of SECTION_6_1) {
      const key = `${method} ${path}`;
      if (pending.has(key)) expect(documented.has(key), `${key} is listed as not built but is documented`).toBe(false);
      else expect(documented.has(key), `${key} is in Section 6.1 and built, but not documented`).toBe(true);
    }
    const spec = new Set(SECTION_6_1.map(([method, path]) => `${method} ${path}`));
    for (const key of documented) expect(spec.has(key), `${key} is documented but not in Section 6.1`).toBe(true);
    expect(doc.openapi).toBe('3.0.3');
  });

  it('documents only routes that really exist', async () => {
    const doc = await document();
    for (const [path, operations] of Object.entries(doc.paths)) {
      for (const method of Object.keys(operations)) {
        const url = `/api/v1${path}`.replace(/\{([^}]+)\}/g, ':$1');
        expect(app!.hasRoute({ method: method.toUpperCase() as 'GET', url }), `${method} ${url}`).toBe(true);
      }
    }
  });

  it('describes POST /order: required fields, string money, closed shape, and its responses', async () => {
    const operation = (await document()).paths['/order']!.post!;
    const schema = operation.requestBody!.content['application/json'].schema;
    expect(schema.required).toEqual(expect.arrayContaining(['market', 'side', 'type']));
    expect(schema.additionalProperties).toBe(false);
    for (const field of ['price', 'quantity', 'quoteQuantity']) {
      expect(schema.properties[field]).toMatchObject({ type: 'string', pattern: '^\\d+$' });
    }
    expect(Object.keys(operation.responses)).toEqual(expect.arrayContaining(['201', '202', '400', '401', '422', '429', '503']));
    expect(operation.security).toEqual([{ bearerAuth: [] }]);
  });

  it('describes parameters, pagination and public routes', async () => {
    const paths = (await document()).paths;
    expect(paths['/order/{orderId}']!.delete!.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'orderId', in: 'path', required: true }),
      expect.objectContaining({ name: 'market', in: 'query', required: false }),
    ]));
    expect(paths['/orders/history']!.get!.parameters.map((p) => p.name).sort()).toEqual(['cursor', 'limit', 'market']);
    expect(paths['/markets']!.get!.security).toBeUndefined();
    expect(paths['/healthz']!.get!.security).toBeUndefined();
    expect(paths['/balances']!.get!.security).toEqual([{ bearerAuth: [] }]);
  });

  it('is not served in production', async () => {
    process.env.NODE_ENV = 'production';
    try {
      const server = await buildApp({ ...config, NODE_ENV: 'production' } as Config, {
        prisma: {} as never, redis: new RedisMock() as never, logger: { info: () => undefined, warn: () => undefined },
      });
      app = server;
      expect((await server.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(404);
    } finally {
      process.env.NODE_ENV = 'test';
    }
  });
});
