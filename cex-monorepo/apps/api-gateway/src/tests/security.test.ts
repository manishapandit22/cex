import { createHmac } from 'node:crypto';
import RedisMock from 'ioredis-mock';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '@cex/config';
import { amt } from '../../../engine/src/test-utils/harness.js';
import { InProcessEngine, MemoryTradingRepo, MemoryWalletRepo } from '../test-utils/in-process-engine.js';

process.env.NODE_ENV = 'test';
const { buildApp } = await import('../index.js');

const SECRET = 'a'.repeat(64);
const config = {
  NODE_ENV: 'test', DATABASE_URL: 'postgresql://x', REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: SECRET, JWT_REFRESH_SECRET: 'b'.repeat(64),
  ACCESS_TOKEN_TTL: '15m', REFRESH_TOKEN_TTL: '7d', CORS_ORIGINS: 'http://localhost:3000',
  API_PORT: 4000, WS_PORT: 8080, MAX_QUEUE_LEN: 1, ENGINE_DATA_DIR: '.', ENGINE_FSYNC_MS: 0, SNAPSHOT_EVERY_N: 1,
  SEED_FROM_DB: true, ENGINE_ASSERT: false, DEV_DEPOSIT_MAX: amt('1000'), SEED_ADMIN_PASSWORD: 'x',
  NEXT_PUBLIC_API_URL: 'http://localhost:4000', NEXT_PUBLIC_WS_URL: 'ws://localhost:8080', LOG_LEVEL: 'silent',
} as Config;

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const ADMIN = '99999999-9999-4999-8999-999999999999';
const SOL = 'SOL_USDT';
const UUID = '33333333-3333-4333-8333-333333333333';

let app: FastifyInstance;
let engine: InProcessEngine;
let wallet: MemoryWalletRepo;
let queries = 0;

/** Auth routes read users; this knows no one, and counts how often the database was asked anything. */
const emptyDatabase = {
  user: { findUnique: async () => { queries += 1; return null; }, create: async ({ data }: { data: { email: string } }) => { queries += 1; return { id: UUID, createdAt: new Date(), role: 'USER', isActive: true, ...data }; } },
  refreshToken: { findUnique: async () => { queries += 1; return null; } },
  auditLog: { create: async () => { queries += 1; return {}; } },
  $queryRawUnsafe: async () => 1,
};

beforeEach(async () => {
  queries = 0;
  engine = new InProcessEngine();
  await engine.run({
    type: 'MARKET_CONFIG',
    payload: { symbol: SOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE' },
  });
  for (const user of [ALICE, BOB]) await engine.run({ type: 'DEPOSIT', userId: user, payload: { asset: 'USDT', amount: amt('10000') } });
  wallet = new MemoryWalletRepo(engine);
  const redis = new RedisMock();
  await redis.flushall();
  app = await buildApp(config, {
    prisma: emptyDatabase as never, redis: redis as never, engine, repo: new MemoryTradingRepo(engine), walletRepo: wallet,
    logger: { info: () => undefined, warn: () => undefined },
  });
});
afterEach(async () => { await app.close(); });

// ----- helpers -----
const b64 = (value: object | string): string => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
function forge(payload: object, options: { alg?: string; secret?: string; signature?: string } = {}): string {
  const head = b64({ alg: options.alg ?? 'HS256', typ: 'JWT' });
  const body = b64(payload);
  const signature = options.signature ?? createHmac('sha256', options.secret ?? SECRET).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${signature}`;
}
const future = (): number => Math.floor(Date.now() / 1000) + 600;
const real = (sub: string, role = 'USER'): string => app.jwt.sign({ sub, role } as never);

let remote = 0;
/** Each request comes from its own address, so the per-IP limit (tested elsewhere) never hides what is being checked. */
function call(method: string, url: string, options: { token?: string | undefined; headers?: Record<string, string>; payload?: unknown; cookies?: Record<string, string> } = {}) {
  remote += 1;
  return app.inject({
    method: method as 'GET', url, remoteAddress: `10.${(remote >> 16) & 255}.${(remote >> 8) & 255}.${remote & 255}`,
    headers: { ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...options.headers },
    ...(options.cookies ? { cookies: options.cookies } : {}),
    ...(options.payload === undefined ? {} : { payload: options.payload as never }),
  });
}

const PROTECTED: Array<[string, string, unknown?]> = [
  ['POST', '/api/v1/order', { market: SOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1') }],
  ['GET', `/api/v1/order/${UUID}`], ['DELETE', `/api/v1/order/${UUID}`],
  ['GET', '/api/v1/orders/open'], ['GET', '/api/v1/orders/history'], ['GET', '/api/v1/trades/mine'], ['GET', '/api/v1/balances'],
  ['POST', '/api/v1/wallet/deposit', { asset: 'USDT', amount: amt('1') }], ['POST', '/api/v1/wallet/withdraw', { asset: 'USDT', amount: amt('1') }],
  ['GET', '/api/v1/wallet/history'], ['GET', '/api/v1/auth/me'],
];
const ADMIN_ONLY: Array<[string, string, unknown?]> = [
  ['POST', '/api/v1/admin/markets', { symbol: 'ETH_USDT', baseAsset: 'ETH', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1') }],
  ['PATCH', '/api/v1/admin/markets', { symbol: SOL, makerFeeBps: 1 }],
  ['POST', `/api/v1/admin/markets/${SOL}/halt`], ['POST', `/api/v1/admin/markets/${SOL}/resume`],
  ['POST', `/api/v1/admin/withdrawals/${UUID}/approve`], ['POST', `/api/v1/admin/withdrawals/${UUID}/reject`],
  ['GET', '/api/v1/admin/fees'], ['GET', '/api/v1/admin/withdrawals'], ['GET', '/api/v1/admin/audit'], ['GET', '/api/v1/admin/test'],
];

describe('authentication cannot be bypassed', () => {
  const valid = (): object => ({ sub: ALICE, role: 'USER', iat: 1, exp: future() });
  const attempts = (): Array<[string, Record<string, unknown>]> => [
    ['no credentials', {}],
    ['empty bearer', { headers: { authorization: 'Bearer ' } }],
    ['bearer without a token', { headers: { authorization: 'Bearer' } }],
    ['basic scheme', { headers: { authorization: `Basic ${Buffer.from('alice:password').toString('base64')}` } }],
    ['raw token, no scheme', { headers: { authorization: forge(valid()) } }],
    ['garbage token', { token: 'not-a-jwt' }],
    ['alg none, no signature', { token: `${b64({ alg: 'none', typ: 'JWT' })}.${b64(valid())}.` }],
    ['alg None (capitalised)', { token: `${b64({ alg: 'None', typ: 'JWT' })}.${b64(valid())}.` }],
    ['alg none with a real-looking signature', { token: forge(valid(), { alg: 'none' }) }],
    ['signed with the wrong secret', { token: forge(valid(), { secret: 'b'.repeat(64) }) }],
    ['signed with an empty secret', { token: forge(valid(), { secret: '' }) }],
    ['signature stripped', { token: forge(valid(), { signature: '' }) }],
    ['signature flipped', { token: forge(valid(), { signature: 'AAAA' }) }],
    ['expired', { token: forge({ ...valid(), exp: Math.floor(Date.now() / 1000) - 10 }) }],
    ['RS256 header over an HMAC signature (algorithm confusion)', { token: forge(valid(), { alg: 'RS256' }) }],
    ['HS512 header', { token: forge(valid(), { alg: 'HS512' }) }],
    ['the token as a cookie instead of a header', { cookies: { token: forge(valid()), accessToken: forge(valid()) } }],
    ['the token in a query string', { headers: {}, query: `?access_token=${forge(valid())}&token=${forge(valid())}` }],
  ];

  it.each(attempts())('every protected route refuses: %s', async (_name, options) => {
    for (const [method, url, payload] of PROTECTED) {
      const query = typeof options.query === 'string' ? options.query : '';
      const response = await call(method, `${url}${url.includes('?') ? '' : query}`, { ...(options as object), payload });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
      expect(response.json().error.code).toBe('UNAUTHORIZED');
    }
    expect(engine.commands.filter((c) => c.type === 'PLACE_ORDER' || c.type === 'CANCEL_ORDER' || c.type === 'WITHDRAW_REQUEST')).toHaveLength(0);
  });

  it('refuses every admin route to those, too (401, not 403: no identity was established)', async () => {
    for (const [name, options] of attempts()) {
      for (const [method, url, payload] of ADMIN_ONLY) {
        const response = await call(method, url, { ...(options as object), payload });
        expect(response.statusCode, `${name}: ${method} ${url}`).toBe(401);
      }
    }
    expect(wallet.audits).toHaveLength(0);
  });

  it('a valid token works, so the refusals above are about the token and nothing else', async () => {
    expect((await call('GET', '/api/v1/balances', { token: real(ALICE) })).statusCode).toBe(200);
    expect((await call('GET', '/api/v1/balances', { token: forge({ sub: ALICE, role: 'USER', exp: future() }) })).statusCode).toBe(200); // a hand-signed token with the right secret is the same thing
  });
});

describe('a token cannot be edited into someone else or something more', () => {
  it('changing the user or the role in the payload breaks the signature', async () => {
    const [head, body, signature] = real(ALICE).split('.') as [string, string, string];
    const asBob = `${head}.${b64({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), sub: BOB })}.${signature}`;
    const asAdmin = `${head}.${b64({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), role: 'ADMIN' })}.${signature}`;
    for (const token of [asBob, asAdmin]) {
      expect((await call('GET', '/api/v1/balances', { token })).statusCode).toBe(401);
      expect((await call('GET', '/api/v1/admin/fees', { token })).statusCode).toBe(401);
    }
  });

  it('a user with a real USER token is forbidden, not let in, on every admin route', async () => {
    for (const [method, url, payload] of ADMIN_ONLY) {
      const response = await call(method, url, { token: real(ALICE, 'USER'), payload });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(response.json().error.code).toBe('FORBIDDEN');
    }
    expect(wallet.audits).toHaveLength(0);
    expect(engine.state.markets.has('ETH_USDT')).toBe(false);
  });

  it('a role claim that is not exactly ADMIN is not admin', async () => {
    for (const role of ['admin', 'Admin', 'ADMIN ', 'ROOT', '', 'ADMIN,USER']) {
      expect((await call('GET', '/api/v1/admin/fees', { token: real(ALICE, role) })).statusCode, JSON.stringify(role)).toBe(403);
    }
    expect((await call('GET', '/api/v1/admin/fees', { token: forge({ sub: ALICE, exp: future() }) })).statusCode).toBe(403); // no role at all
    expect((await call('GET', '/api/v1/admin/fees', { token: real(ADMIN, 'ADMIN') })).statusCode).toBe(200);
  });

  it('claims in a request body or header never grant identity', async () => {
    const response = await call('POST', '/api/v1/order', {
      token: real(ALICE), headers: { 'x-user-id': BOB, 'x-user-role': 'ADMIN' },
      payload: { market: SOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1'), userId: BOB },
    });
    expect(response.statusCode).toBe(400); // userId is not a field
    const accepted = await call('POST', '/api/v1/order', { token: real(ALICE), headers: { 'x-user-id': BOB }, payload: { market: SOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1') } });
    expect(accepted.statusCode).toBe(201);
    expect(engine.commands.filter((c) => c.type === 'PLACE_ORDER').every((c) => c.userId === ALICE)).toBe(true);
  });
});

describe('one user cannot reach another\'s data (IDOR)', () => {
  it('orders, trades, balances, wallet history and withdrawals belong to their owner', async () => {
    const placed = await call('POST', '/api/v1/order', { token: real(ALICE), payload: { market: SOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1') } });
    const orderId = placed.json().orderId as string;
    await call('POST', '/api/v1/wallet/deposit', { token: real(ALICE), payload: { asset: 'USDT', amount: amt('5') } });
    const withdrawalId = (await call('POST', '/api/v1/wallet/withdraw', { token: real(ALICE), payload: { asset: 'USDT', amount: amt('7') } })).json().withdrawalId as string;

    // Bob cannot read it, list it, cancel it, or see its money.
    expect((await call('GET', `/api/v1/order/${orderId}`, { token: real(BOB) })).statusCode).toBe(404);
    expect((await call('GET', '/api/v1/orders/open', { token: real(BOB) })).json().orders).toEqual([]);
    expect((await call('GET', '/api/v1/orders/history', { token: real(BOB) })).json().orders).toEqual([]);
    expect((await call('DELETE', `/api/v1/order/${orderId}`, { token: real(BOB) })).statusCode).toBe(404);
    expect((await call('DELETE', `/api/v1/order/${orderId}?market=${SOL}`, { token: real(BOB) })).statusCode).toBe(404);
    expect((await call('GET', '/api/v1/wallet/history', { token: real(BOB) })).json().items).toEqual([]);
    expect(engine.state.markets.get(SOL)!.book.size).toBe(1); // Alice's order is still there

    // A missing order and someone else's look the same, so ids cannot be probed.
    const theirs = await call('GET', `/api/v1/order/${orderId}`, { token: real(BOB) });
    const nobodys = await call('GET', `/api/v1/order/${UUID}`, { token: real(BOB) });
    expect(theirs.json()).toEqual(nobodys.json());
    expect((await call('DELETE', `/api/v1/order/${orderId}?market=${SOL}`, { token: real(BOB) })).json().error.code)
      .toBe((await call('DELETE', `/api/v1/order/${UUID}?market=${SOL}`, { token: real(BOB) })).json().error.code);

    // A user cannot approve their own withdrawal, or anyone's.
    for (const user of [ALICE, BOB]) {
      expect((await call('POST', `/api/v1/admin/withdrawals/${withdrawalId}/approve`, { token: real(user) })).statusCode).toBe(403);
    }
    expect(wallet.withdrawalRows[0]!.status).toBe('PENDING');
    // Alice still sees all of her own.
    expect((await call('GET', `/api/v1/order/${orderId}`, { token: real(ALICE) })).statusCode).toBe(200);
  });

  it('a query for another user\'s data by naming them does nothing', async () => {
    await call('POST', '/api/v1/order', { token: real(ALICE), payload: { market: SOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1') } });
    for (const url of [`/api/v1/orders/open?userId=${ALICE}`, `/api/v1/balances?userId=${ALICE}`, `/api/v1/trades/mine?userId=${ALICE}`, `/api/v1/orders/history?userId=${ALICE}`]) {
      const response = await call('GET', url, { token: real(BOB) });
      expect([200, 400], url).toContain(response.statusCode); // refused as an unknown parameter, or ignored; never honoured
      expect(JSON.stringify(response.json())).not.toContain('"orderId"');
    }
  });
});

describe('hostile input on every input of every endpoint', () => {
  const STRINGS = [
    "' OR '1'='1", "1; DROP TABLE \"User\"; --", "' UNION SELECT * FROM \"User\" --", '" OR ""="', "admin'--", "'; SELECT pg_sleep(5); --",
    '{"$ne":null}', '{"$gt":""}', '$where: 1', '../../etc/passwd', '..\\..\\windows\\system32', '\u0000', 'a\u0000b', '%00', '%27%20OR%201=1',
    '<script>alert(1)</script>', '${7*7}', '{{7*7}}', '__proto__', 'constructor', 'prototype', '-1', '-0', '1e999', 'NaN', 'Infinity', '0x41',
    '９９', '١٢٣', '‮', '\r\nSet-Cookie: x=1', 'A'.repeat(10_000), ' ', '',
  ];
  const NON_STRINGS: unknown[] = [null, true, false, 0, -1, 1.5, 2 ** 64, Number.MAX_SAFE_INTEGER + 2, [], ['a'], ['$ne'], {}, { $ne: null }, { $gt: '' }, { __proto__: { admin: true } }, [[]], [{ $ne: 1 }]];

  interface Route { method: string; url: string; as: 'user' | 'admin' | 'none'; body?: Record<string, unknown>; query?: Record<string, string>; params?: Record<string, string>; }
  const routes: Route[] = [
    { method: 'POST', url: '/api/v1/auth/signup', as: 'none', body: { email: 'new@example.test', password: 'correct-horse-battery' } },
    { method: 'POST', url: '/api/v1/auth/signin', as: 'none', body: { email: 'alice@example.test', password: 'correct-horse-battery' } },
    { method: 'POST', url: '/api/v1/order', as: 'user', body: { market: SOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1'), postOnly: false, ioc: false, clientOrderId: 'abc' } },
    { method: 'GET', url: '/api/v1/order/:orderId', as: 'user', params: { orderId: UUID } },
    { method: 'DELETE', url: '/api/v1/order/:orderId', as: 'user', params: { orderId: UUID }, query: { market: SOL } },
    { method: 'GET', url: '/api/v1/orders/open', as: 'user', query: { market: SOL } },
    { method: 'GET', url: '/api/v1/orders/history', as: 'user', query: { market: SOL, side: 'BUY', status: 'FILLED', from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z', cursor: 'abc', limit: '10' } },
    { method: 'GET', url: '/api/v1/trades/mine', as: 'user', query: { market: SOL, side: 'BUY', from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z', cursor: '5', limit: '10' } },
    { method: 'GET', url: '/api/v1/depth', as: 'none', query: { market: SOL, limit: '5' } },
    { method: 'GET', url: '/api/v1/ticker', as: 'none', query: { market: SOL } },
    { method: 'GET', url: '/api/v1/trades', as: 'none', query: { market: SOL, limit: '5' } },
    { method: 'GET', url: '/api/v1/klines', as: 'none', query: { market: SOL, interval: '15m', limit: '5' } },
    { method: 'POST', url: '/api/v1/wallet/deposit', as: 'user', body: { asset: 'USDT', amount: amt('1') } },
    { method: 'POST', url: '/api/v1/wallet/withdraw', as: 'user', body: { asset: 'USDT', amount: amt('1') } },
    { method: 'GET', url: '/api/v1/wallet/history', as: 'user', query: { cursor: 'abc', limit: '5' } },
    { method: 'POST', url: '/api/v1/admin/markets', as: 'admin', body: { symbol: 'ETH_USDT', baseAsset: 'ETH', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1'), makerFeeBps: 8, takerFeeBps: 10 } },
    { method: 'PATCH', url: '/api/v1/admin/markets', as: 'admin', body: { symbol: SOL, makerFeeBps: 5 } },
    { method: 'POST', url: '/api/v1/admin/markets/:symbol/halt', as: 'admin', params: { symbol: SOL } },
    { method: 'POST', url: '/api/v1/admin/markets/:symbol/resume', as: 'admin', params: { symbol: SOL } },
    { method: 'POST', url: '/api/v1/admin/withdrawals/:id/approve', as: 'admin', params: { id: UUID } },
    { method: 'POST', url: '/api/v1/admin/withdrawals/:id/reject', as: 'admin', params: { id: UUID } },
    { method: 'GET', url: '/api/v1/admin/withdrawals', as: 'admin', query: { status: 'PENDING', limit: '5' } },
    { method: 'GET', url: '/api/v1/admin/audit', as: 'admin', query: { limit: '5' } },
  ];
  const token = (as: Route['as']): string | undefined => (as === 'user' ? real(ALICE) : as === 'admin' ? real(ADMIN, 'ADMIN') : undefined);
  const withPath = (url: string, params: Record<string, string> = {}): string => url.replace(/:(\w+)/g, (_m, name: string) => encodeURIComponent(params[name] ?? 'x'));
  const qs = (query: Record<string, string> = {}): string => (Object.keys(query).length ? `?${new URLSearchParams(query).toString()}` : '');

  /** The one rule for all of them: hostile input is answered with a client error or a normal answer, never a crash. */
  async function expectSafe(response: Awaited<ReturnType<typeof call>>, label: string): Promise<void> {
    expect(response.statusCode, label).toBeLessThan(500);
    const text = response.body;
    expect(text, label).not.toMatch(/stack|at .*\.(ts|js):\d+|prisma|SQL|syntax error|ECONN|node_modules|Error:/i);
    if (response.statusCode >= 400) expect(response.json().error, label).toMatchObject({ code: expect.any(String), message: expect.any(String) });
  }

  it('the base requests are fine, so the failures below come from the hostile value and nothing else', async () => {
    for (const route of routes) {
      const response = await call(route.method, `${withPath(route.url, route.params)}${qs(route.query)}`, { token: token(route.as), payload: route.body });
      expect(response.statusCode, `${route.method} ${route.url}`).toBeLessThan(500);
    }
  });

  it('string payloads in every body field, query parameter and path parameter', async () => {
    let sent = 0;
    for (const route of routes) {
      for (const [field] of Object.entries(route.body ?? {})) {
        for (const value of [...STRINGS, ...NON_STRINGS]) {
          const response = await call(route.method, `${withPath(route.url, route.params)}${qs(route.query)}`, { token: token(route.as), payload: JSON.stringify({ ...route.body, [field]: value }), headers: { 'content-type': 'application/json' } });
          await expectSafe(response, `${route.method} ${route.url} body.${field}=${JSON.stringify(value)?.slice(0, 40)}`);
          sent += 1;
        }
      }
      for (const [field] of Object.entries(route.query ?? {})) {
        for (const value of STRINGS) {
          const response = await call(route.method, `${withPath(route.url, route.params)}${qs({ ...route.query, [field]: value })}`, { token: token(route.as), payload: route.body });
          await expectSafe(response, `${route.method} ${route.url} query.${field}=${JSON.stringify(value).slice(0, 40)}`);
          sent += 1;
        }
      }
      for (const [field] of Object.entries(route.params ?? {})) {
        for (const value of STRINGS.filter((s) => s !== '')) {
          const response = await call(route.method, `${withPath(route.url, { ...route.params, [field]: value })}${qs(route.query)}`, { token: token(route.as), payload: route.body });
          await expectSafe(response, `${route.method} ${route.url} param.${field}=${JSON.stringify(value).slice(0, 40)}`);
          sent += 1;
        }
      }
    }
    expect(sent).toBeGreaterThan(2000);
    // Nothing the hostile input did polluted the process.
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'admin')).toBe(false);
  }, 300_000);

  it('hostile values in the fields of an order never become a command the engine sees, unless they are valid', async () => {
    const before = engine.commands.length;
    for (const field of ['market', 'side', 'type', 'price', 'quantity', 'quoteQuantity', 'clientOrderId', 'postOnly', 'ioc']) {
      for (const value of [...STRINGS, ...NON_STRINGS]) {
        const response = await call('POST', '/api/v1/order', { token: real(ALICE), headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ market: SOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1'), [field]: value }) });
        if (response.statusCode === 201) continue; // a value that happens to be valid (an empty clientOrderId is dropped, say) is just an order
        expect(response.statusCode, `${field}=${JSON.stringify(value)?.slice(0, 30)}`).toBeLessThan(500);
      }
    }
    // Every command that did reach the engine is a well-formed order from Alice.
    for (const command of engine.commands.slice(before)) {
      expect(command.type).toBe('PLACE_ORDER');
      expect(command.userId).toBe(ALICE);
      expect(command.payload.market).toBe(SOL);
      expect(['BUY', 'SELL']).toContain(command.payload.side);
      expect(command.payload.price).toMatch(/^\d+$/);
      expect(command.payload.quantity).toMatch(/^\d+$/);
    }
  }, 120_000);

  it('hostile input to sign-up and sign-in never reaches the database as anything but a bound value', async () => {
    for (const email of ["' OR '1'='1", "admin'--", 'a@b.co; DROP TABLE "User"', '{"$ne":null}', 'x'.repeat(300) + '@b.co']) {
      const response = await call('POST', '/api/v1/auth/signup', { payload: JSON.stringify({ email, password: 'correct-horse-battery' }), headers: { 'content-type': 'application/json' } });
      expect(response.statusCode, email.slice(0, 30)).toBe(400);
    }
    expect(queries).toBe(0); // an invalid email is stopped before any query
    for (const password of ["' OR '1'='1", '{"$ne":null}', '\u0000', 'A'.repeat(10_000)]) {
      const response = await call('POST', '/api/v1/auth/signin', { payload: JSON.stringify({ email: 'nobody@example.test', password }), headers: { 'content-type': 'application/json' } });
      expect([400, 401], password.slice(0, 20)).toContain(response.statusCode);
    }
  });
});

describe('the transport and the error handling', () => {
  it('rejects malformed and oversized bodies without a stack trace', async () => {
    const garbled = await call('POST', '/api/v1/order', { token: real(ALICE), payload: '{"market":', headers: { 'content-type': 'application/json' } });
    expect(garbled.statusCode).toBe(400);
    expect(garbled.json().error.code).toBe('BAD_REQUEST');
    const huge = await call('POST', '/api/v1/order', { token: real(ALICE), payload: JSON.stringify({ market: SOL, note: 'x'.repeat(70_000) }), headers: { 'content-type': 'application/json' } });
    expect(huge.statusCode).toBe(413);
    expect(huge.json().error.code).toBe('PAYLOAD_TOO_LARGE');
    for (const response of [garbled, huge]) expect(response.body).not.toMatch(/stack|node_modules|\.ts:\d+/);
    const wrongType = await call('POST', '/api/v1/order', { token: real(ALICE), payload: 'market=SOL_USDT', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(wrongType.statusCode).toBe(415);
    expect(wrongType.json().error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(engine.commands.filter((c) => c.type === 'PLACE_ORDER')).toHaveLength(0);
  });

  it('unknown routes and methods get a plain 404, and sensitive headers are set', async () => {
    const missing = await call('GET', '/api/v1/does-not-exist');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found.', details: {} } });
    expect((await call('GET', '/.env')).statusCode).toBe(404);
    expect((await call('GET', '/api/v1/../../etc/passwd')).statusCode).toBeLessThan(500);
    const ok = await call('GET', '/api/v1/healthz');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(ok.headers['x-powered-by']).toBeUndefined();
    expect(ok.headers['strict-transport-security']).toBeDefined();
    expect(ok.headers['x-request-id']).toBeDefined();
  });

  it('a spoofed X-Forwarded-For does not get a fresh per-IP allowance', async () => {
    remote = 0;
    let blocked = 0;
    for (let i = 0; i < 110; i += 1) {
      const response = await app.inject({ method: 'GET', url: '/api/v1/markets', remoteAddress: '10.77.77.77', headers: { 'x-forwarded-for': `203.0.113.${i % 250}`, 'x-real-ip': `198.51.100.${i % 250}` } });
      if (response.statusCode === 429) blocked += 1;
    }
    expect(blocked).toBe(10);
  });

  it('behind a trusted proxy each forwarded client is counted on its own, not all lumped together under the proxy', async () => {
    const proxied = await buildApp({ ...config, TRUST_PROXY: true } as Config, {
      prisma: emptyDatabase as never, redis: new RedisMock() as never, engine, repo: new MemoryTradingRepo(engine), logger: { info: () => undefined, warn: () => undefined },
    });
    try {
      const fromNginx = '172.20.0.2'; // every connection arrives from the proxy's address
      const hit = (client: string) => proxied.inject({ method: 'GET', url: '/api/v1/markets', remoteAddress: fromNginx, headers: { 'x-forwarded-for': client } });
      let blockedA = 0;
      for (let i = 0; i < 105; i += 1) if ((await hit('203.0.113.9')).statusCode === 429) blockedA += 1;
      expect(blockedA).toBe(5); // client A reached its own limit of 100
      expect((await hit('198.51.100.7')).statusCode).toBe(200); // client B, through the same proxy, is unaffected
      expect((await hit('203.0.113.9')).statusCode).toBe(429); // and A is still limited
    } finally {
      await proxied.close();
    }
  });

  it('CORS only allows the configured origin', async () => {
    const allowed = await app.inject({ method: 'OPTIONS', url: '/api/v1/order', headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'POST' } });
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    const other = await app.inject({ method: 'OPTIONS', url: '/api/v1/order', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });
});
