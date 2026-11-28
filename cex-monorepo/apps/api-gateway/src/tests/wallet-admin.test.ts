import RedisMock from 'ioredis-mock';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '@cex/config';
import { checkInvariants, Ledger } from '../../../engine/src/engine/index.js';
import { amt } from '../../../engine/src/test-utils/harness.js';
import { InProcessEngine, MemoryTradingRepo, MemoryWalletRepo } from '../test-utils/in-process-engine.js';

process.env.NODE_ENV = 'test';
const { buildApp } = await import('../index.js');

const config = {
  NODE_ENV: 'test', DATABASE_URL: 'postgresql://x', REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64),
  ACCESS_TOKEN_TTL: '15m', REFRESH_TOKEN_TTL: '7d', CORS_ORIGINS: 'http://localhost:3000',
  API_PORT: 4000, WS_PORT: 8080, MAX_QUEUE_LEN: 1, ENGINE_DATA_DIR: '.', ENGINE_FSYNC_MS: 0, SNAPSHOT_EVERY_N: 1,
  SEED_FROM_DB: true, ENGINE_ASSERT: false, DEV_DEPOSIT_MAX: amt('1000'), SEED_ADMIN_PASSWORD: 'x',
  NEXT_PUBLIC_API_URL: 'http://localhost:4000', NEXT_PUBLIC_WS_URL: 'ws://localhost:8080', LOG_LEVEL: 'silent',
} as Config;

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const ADMIN = '99999999-9999-4999-8999-999999999999';
const SOL = 'SOL_USDT';

let app: FastifyInstance;
let engine: InProcessEngine;
let wallet: MemoryWalletRepo;

beforeEach(async () => {
  engine = new InProcessEngine();
  await engine.run({
    type: 'MARKET_CONFIG',
    payload: { symbol: SOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE' },
  });
  wallet = new MemoryWalletRepo(engine);
  const redis = new RedisMock();
  await redis.flushall();
  app = await buildApp(config, {
    prisma: {} as never, redis: redis as never, engine, repo: new MemoryTradingRepo(engine), walletRepo: wallet,
    logger: { info: () => undefined, warn: () => undefined },
  });
});
afterEach(async () => { await app.close(); });

const bearer = (sub: string, role = 'USER') => ({ authorization: `Bearer ${app.jwt.sign({ sub, role } as never)}` });
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, user: string, payload?: unknown, role = 'USER') =>
  app.inject({ method, url, headers: bearer(user, role), payload: payload as never });
const deposit = (user: string, asset: string, amount: string) => call('POST', '/api/v1/wallet/deposit', user, { asset, amount: amt(amount) });
const withdraw = (user: string, asset: string, amount: string) => call('POST', '/api/v1/wallet/withdraw', user, { asset, amount: amt(amount) });
const admin = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => call(method, url, ADMIN, payload, 'ADMIN');
const balances = async (user: string) => (await call('GET', '/api/v1/balances', user)).json().balances as Array<{ asset: string; available: string; locked: string }>;
const order = (user: string, side: 'BUY' | 'SELL', price: string, quantity: string) =>
  call('POST', '/api/v1/order', user, { market: SOL, side, type: 'LIMIT', price: amt(price), quantity: amt(quantity) });

describe('deposits', () => {
  it('credits the account and returns the new balance, a row, and history', async () => {
    const response = await deposit(ALICE, 'USDT', '500');
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ status: 'COMPLETED', balance: { asset: 'USDT', available: amt('500'), locked: '0' } });
    expect(await balances(ALICE)).toEqual([{ asset: 'USDT', available: amt('500'), locked: '0' }]);
    expect(wallet.depositRows).toHaveLength(1);
    const history = (await call('GET', '/api/v1/wallet/history', ALICE)).json();
    expect(history.items).toEqual([expect.objectContaining({ type: 'DEPOSIT', asset: 'USDT', amount: amt('500') })]);
  });

  it('refuses unknown assets, bad payloads and the unauthenticated', async () => {
    expect((await deposit(ALICE, 'DOGE', '1')).json().error.code).toBe('UNKNOWN_ASSET');
    expect((await call('POST', '/api/v1/wallet/deposit', ALICE, { asset: 'USDT', amount: '0' })).statusCode).toBe(400);
    expect((await call('POST', '/api/v1/wallet/deposit', ALICE, { asset: 'USDT', amount: 'x' })).statusCode).toBe(400);
    expect((await call('POST', '/api/v1/wallet/deposit', ALICE, { asset: 'USDT', amount: amt('1'), userId: BOB })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/v1/wallet/deposit', payload: { asset: 'USDT', amount: '1' } })).statusCode).toBe(401);
    expect(wallet.depositRows).toHaveLength(0);
  });

  it('enforces the per-request cap and the daily cap, and gives back what a refused deposit reserved', async () => {
    const tooBig = await deposit(ALICE, 'USDT', '1000.00000001');
    expect(tooBig.statusCode).toBe(422);
    expect(tooBig.json().error).toMatchObject({ code: 'DEPOSIT_LIMIT_EXCEEDED', details: { max: amt('1000') } });

    expect((await deposit(ALICE, 'USDT', '600')).statusCode).toBe(201);
    const second = await deposit(ALICE, 'USDT', '600');
    expect(second.statusCode).toBe(422);
    expect(second.json().error.code).toBe('DAILY_DEPOSIT_LIMIT_EXCEEDED');
    expect((await deposit(ALICE, 'USDT', '400')).statusCode).toBe(201); // 600 + 400 = the cap exactly; the refusal released its 600
    expect((await deposit(ALICE, 'USDT', '0.00000001')).statusCode).toBe(422);
    expect((await deposit(BOB, 'USDT', '1000')).statusCode).toBe(201); // the cap is per user
    expect(wallet.depositRows.filter((d) => d.userId === ALICE)).toHaveLength(2);
  });

  it('keeps a deposit the engine has queued but not yet answered', async () => {
    engine.mode = 'pending';
    const response = await deposit(ALICE, 'USDT', '100');
    expect(response.statusCode).toBe(202);
    expect(response.json().status).toBe('PENDING');
    expect(wallet.depositRows).toHaveLength(1);
    engine.mode = 'normal';
    expect((await deposit(ALICE, 'USDT', '901')).statusCode).toBe(422); // the queued 100 still counts toward today
  });
});

describe('withdrawals', () => {
  beforeEach(async () => { await deposit(ALICE, 'USDT', '1000'); });

  it('locks the funds, leaves a PENDING row, and refuses more than is available', async () => {
    const ok = await withdraw(ALICE, 'USDT', '300');
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ status: 'PENDING', balance: { available: amt('700'), locked: amt('300') } });
    expect(wallet.withdrawalRows[0]).toMatchObject({ status: 'PENDING', amount: BigInt(amt('300')) });

    const tooMuch = await withdraw(ALICE, 'USDT', '800');
    expect(tooMuch.statusCode).toBe(422);
    expect(tooMuch.json().error.code).toBe('INSUFFICIENT_FUNDS');
    expect(wallet.withdrawalRows[1]!.status).toBe('REJECTED');
    expect(await balances(ALICE)).toEqual([{ asset: 'USDT', available: amt('700'), locked: amt('300') }]);
  });

  it('admin rejection restores available; approval removes the locked amount; neither can be repeated', async () => {
    const rejected = (await withdraw(ALICE, 'USDT', '300')).json().withdrawalId as string;
    const approved = (await withdraw(ALICE, 'USDT', '200')).json().withdrawalId as string;

    expect((await admin('POST', `/api/v1/admin/withdrawals/${rejected}/reject`)).statusCode).toBe(200);
    expect(await balances(ALICE)).toEqual([{ asset: 'USDT', available: amt('800'), locked: amt('200') }]);

    expect((await admin('POST', `/api/v1/admin/withdrawals/${approved}/approve`)).statusCode).toBe(200);
    expect(await balances(ALICE)).toEqual([{ asset: 'USDT', available: amt('800'), locked: '0' }]);
    expect(wallet.withdrawalRows.map((w) => w.status)).toEqual(['REJECTED', 'COMPLETED']);

    for (const [id, action] of [[rejected, 'approve'], [approved, 'reject'], [approved, 'approve']] as const) {
      const again = await admin('POST', `/api/v1/admin/withdrawals/${id}/${action}`);
      expect(again.statusCode).toBe(409);
      expect(again.json().error.code).toBe('WITHDRAWAL_NOT_PENDING');
    }
    expect((await admin('POST', '/api/v1/admin/withdrawals/00000000-0000-4000-8000-000000000000/approve')).statusCode).toBe(404);
    expect(wallet.audits).toHaveLength(2); // the refusals above wrote nothing
  });

  it('pages history across deposits and withdrawals', async () => {
    await withdraw(ALICE, 'USDT', '1');
    await withdraw(ALICE, 'USDT', '2');
    const first = (await call('GET', '/api/v1/wallet/history?limit=2', ALICE)).json();
    expect(first.items).toHaveLength(2);
    expect(first.items.map((i: { amount: string }) => i.amount)).toEqual([amt('2'), amt('1')]);
    const second = (await call('GET', `/api/v1/wallet/history?limit=2&cursor=${first.nextCursor}`, ALICE)).json();
    expect(second.items).toEqual([expect.objectContaining({ type: 'DEPOSIT' })]);
    expect(second.nextCursor).toBeNull();
    expect((await call('GET', '/api/v1/wallet/history?cursor=garbage', ALICE)).statusCode).toBe(400);
  });
});

describe('admin access and auditing', () => {
  const routes: Array<['GET' | 'POST' | 'PATCH', string, unknown?]> = [
    ['POST', '/api/v1/admin/markets', { symbol: 'ETH_USDT', baseAsset: 'ETH', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1') }],
    ['PATCH', '/api/v1/admin/markets', { symbol: SOL, makerFeeBps: 5 }],
    ['POST', `/api/v1/admin/markets/${SOL}/halt`], ['POST', `/api/v1/admin/markets/${SOL}/resume`],
    ['POST', '/api/v1/admin/withdrawals/00000000-0000-4000-8000-000000000000/approve'],
    ['POST', '/api/v1/admin/withdrawals/00000000-0000-4000-8000-000000000000/reject'],
    ['GET', '/api/v1/admin/fees'], ['GET', '/api/v1/admin/withdrawals'], ['GET', '/api/v1/admin/audit'],
  ];

  it('answers 403 to a signed-in non-admin and 401 to nobody on every admin route', async () => {
    for (const [method, url, payload] of routes) {
      expect((await call(method, url, ALICE, payload)).statusCode, `${method} ${url} as user`).toBe(403);
      expect((await app.inject({ method, url, payload: payload as never })).statusCode, `${method} ${url} anonymous`).toBe(401);
    }
    expect(wallet.audits).toHaveLength(0);
    expect(engine.state.markets.has('ETH_USDT')).toBe(false);
  });

  it('writes exactly one audit row per admin action, with actor and before/after', async () => {
    await deposit(ALICE, 'USDT', '500');
    const withdrawalId = (await withdraw(ALICE, 'USDT', '100')).json().withdrawalId as string;

    expect((await admin('POST', '/api/v1/admin/markets', routes[0]![2])).statusCode).toBe(201);
    expect((await admin('PATCH', '/api/v1/admin/markets', { symbol: SOL, makerFeeBps: 5, takerFeeBps: 12 })).statusCode).toBe(200);
    expect((await admin('POST', `/api/v1/admin/markets/${SOL}/halt`)).statusCode).toBe(200);
    expect((await admin('POST', `/api/v1/admin/markets/${SOL}/resume`)).statusCode).toBe(200);
    expect((await admin('POST', `/api/v1/admin/withdrawals/${withdrawalId}/approve`)).statusCode).toBe(200);

    expect(wallet.audits.map((a) => a.action)).toEqual([
      'ADMIN_MARKET_CREATE', 'ADMIN_MARKET_UPDATE', 'ADMIN_MARKET_HALT', 'ADMIN_MARKET_RESUME', 'ADMIN_WITHDRAWAL_APPROVE',
    ]);
    expect(wallet.audits.every((a) => a.actorId === ADMIN)).toBe(true);
    expect(wallet.audits[1]!.meta).toMatchObject({ symbol: SOL, before: { makerFeeBps: 8, takerFeeBps: 10 }, after: { makerFeeBps: 5, takerFeeBps: 12 } });
    expect(wallet.audits[2]!.meta).toMatchObject({ before: { status: 'ACTIVE' }, after: { status: 'HALTED' } });
    expect(wallet.audits[4]!.meta).toMatchObject({ withdrawalId, userId: ALICE, amount: amt('100'), before: { status: 'PENDING' }, after: { status: 'COMPLETED' } });
    expect(JSON.stringify(wallet.audits)).not.toContain('"n"'); // bigint became strings, nothing exotic
  });

  it('creates a market the engine then trades, rejects duplicates and bad updates, and applies new fees', async () => {
    expect((await admin('POST', '/api/v1/admin/markets', routes[0]![2])).statusCode).toBe(201);
    expect(engine.state.markets.get('ETH_USDT')!.config.status).toBe('ACTIVE');
    const markets = (await app.inject({ method: 'GET', url: '/api/v1/markets' })).json().markets as Array<{ symbol: string }>;
    expect(markets.map((m) => m.symbol)).toEqual(['ETH_USDT', SOL]);
    expect((await admin('POST', '/api/v1/admin/markets', routes[0]![2])).json().error.code).toBe('MARKET_EXISTS');
    expect((await admin('POST', '/api/v1/admin/markets', { ...(routes[0]![2] as object), symbol: 'ETH_BTC' })).statusCode).toBe(400);
    expect((await admin('PATCH', '/api/v1/admin/markets', { symbol: 'NOPE_USDT', makerFeeBps: 1 })).statusCode).toBe(404);
    expect((await admin('PATCH', '/api/v1/admin/markets', { symbol: SOL, makerFeeBps: 5000 })).statusCode).toBe(400);
    expect((await admin('POST', '/api/v1/admin/markets/NOPE_USDT/halt')).statusCode).toBe(404);
    expect(wallet.audits).toHaveLength(1);
  });

  it('a halted market refuses new orders but still takes cancels, and resumes', async () => {
    await deposit(ALICE, 'USDT', '1000');
    const placed = (await order(ALICE, 'BUY', '100', '2')).json().orderId as string;
    await admin('POST', `/api/v1/admin/markets/${SOL}/halt`);

    const refused = await order(ALICE, 'BUY', '100', '1');
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error.code).toBe('MARKET_NOT_ACTIVE');
    const cancelled = await call('DELETE', `/api/v1/order/${placed}`, ALICE);
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().status).toBe('CANCELLED');

    await admin('POST', `/api/v1/admin/markets/${SOL}/resume`);
    expect((await order(ALICE, 'BUY', '100', '1')).statusCode).toBe(201);
  });
});

describe('admin lists', () => {
  it('shows the pending withdrawals oldest first with the user, and the audit log newest first', async () => {
    await deposit(ALICE, 'USDT', '900');
    await deposit(BOB, 'USDT', '900');
    const first = (await withdraw(ALICE, 'USDT', '10')).json().withdrawalId as string;
    const second = (await withdraw(BOB, 'USDT', '20')).json().withdrawalId as string;
    await withdraw(ALICE, 'USDT', '30');

    const queue = (await admin('GET', '/api/v1/admin/withdrawals')).json().withdrawals as Array<{ id: string; userId: string; email: string; amount: string; status: string }>;
    expect(queue.map((w) => w.amount)).toEqual([amt('10'), amt('20'), amt('30')]);
    expect(queue[0]).toMatchObject({ id: first, userId: ALICE, status: 'PENDING', email: expect.stringContaining('@') });

    await admin('POST', `/api/v1/admin/withdrawals/${first}/approve`);
    await admin('POST', `/api/v1/admin/withdrawals/${second}/reject`);
    expect(((await admin('GET', '/api/v1/admin/withdrawals')).json().withdrawals as unknown[])).toHaveLength(1);
    const done = (await admin('GET', '/api/v1/admin/withdrawals?status=COMPLETED')).json().withdrawals as Array<{ id: string }>;
    expect(done.map((w) => w.id)).toEqual([first]);
    expect(((await admin('GET', '/api/v1/admin/withdrawals?limit=1&status=REJECTED')).json().withdrawals as unknown[])).toHaveLength(1);

    const audit = (await admin('GET', '/api/v1/admin/audit?limit=5')).json().entries as Array<{ action: string; actorId: string; meta: { before: unknown }; createdAt: string }>;
    expect(audit.map((e) => e.action)).toEqual(['ADMIN_WITHDRAWAL_REJECT', 'ADMIN_WITHDRAWAL_APPROVE']);
    expect(audit[0]).toMatchObject({ actorId: ADMIN, meta: { before: { status: 'PENDING' } } });
    expect(new Date(audit[0]!.createdAt).getTime()).toBeGreaterThan(new Date(audit[1]!.createdAt).getTime());
  });

  it('refuses bad query values', async () => {
    expect((await admin('GET', '/api/v1/admin/withdrawals?status=NOPE')).statusCode).toBe(400);
    expect((await admin('GET', '/api/v1/admin/withdrawals?limit=201')).statusCode).toBe(400);
    expect((await admin('GET', '/api/v1/admin/audit?limit=0')).statusCode).toBe(400);
  });
});

describe('conservation (invariant 2)', () => {
  it('holds across mixed deposits, withdrawals and trades, in the engine and in the projection', async () => {
    for (const user of [ALICE, BOB]) {
      await deposit(user, 'USDT', '1000');
      await deposit(user, 'SOL', '50');
    }
    await call('POST', '/api/v1/wallet/deposit', ALICE, { asset: 'USDT', amount: amt('1000') }); // 2nd of the day: refused (2000 > 1000)
    for (let i = 0; i < 6; i += 1) {
      await order(ALICE, 'SELL', '100', '1');
      await order(BOB, 'BUY', '100.5', '1'); // crosses, fills at 100
      await order(BOB, 'SELL', '101', '0.5');
      await order(ALICE, 'BUY', '101', '0.5');
    }
    const w1 = (await withdraw(ALICE, 'USDT', '100')).json().withdrawalId as string;
    const w2 = (await withdraw(BOB, 'SOL', '5')).json().withdrawalId as string;
    const w3 = (await withdraw(BOB, 'USDT', '50')).json().withdrawalId as string;
    await admin('POST', `/api/v1/admin/withdrawals/${w1}/approve`);
    await admin('POST', `/api/v1/admin/withdrawals/${w2}/reject`);
    await admin('POST', `/api/v1/admin/withdrawals/${w3}/approve`);

    const ledger = engine.state.balances as Ledger;
    expect(() => ledger.checkConservation()).not.toThrow();
    expect(() => checkInvariants(engine.state)).not.toThrow();

    // Projection: per asset, user holdings + collected fees = deposited − withdrawn.
    const deposited: Record<string, bigint> = { USDT: BigInt(amt('2000')), SOL: BigInt(amt('100')) };
    const withdrawn: Record<string, bigint> = { USDT: BigInt(amt('150')), SOL: 0n };
    const held: Record<string, bigint> = { USDT: 0n, SOL: 0n };
    for (const user of [ALICE, BOB]) for (const b of await balances(user)) held[b.asset] = (held[b.asset] ?? 0n) + BigInt(b.available) + BigInt(b.locked);
    const fees = (await admin('GET', '/api/v1/admin/fees')).json().fees as Array<{ asset: string; total: string }>;
    expect(fees.length).toBeGreaterThan(0);
    for (const { asset, total } of fees) held[asset] = (held[asset] ?? 0n) + BigInt(total);
    expect(held).toEqual({ USDT: deposited.USDT! - withdrawn.USDT!, SOL: deposited.SOL! - withdrawn.SOL! });
  });
});
