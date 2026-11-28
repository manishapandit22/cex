import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '@cex/db';
import { PrismaTradingRepo } from './trading-repo.js';
import { PrismaWalletRepo } from './wallet-repo.js';

/**
 * These check the queries the repos build (which rows, in what order, how many, with which filters) against a fake
 * client that records them. They do not run SQL: that is for the Postgres integration suite.
 */
type Call = { model: string; method: string; args: Record<string, unknown> };

function fakePrisma(results: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const raw: Array<{ strings: readonly string[]; values: unknown[] }> = [];
  const model = (name: string) => new Proxy({}, {
    get: (_target, method: string) => async (args: Record<string, unknown> = {}) => {
      calls.push({ model: name, method, args });
      const key = `${name}.${method}`;
      if (!(key in results)) return [];
      const answer = results[key];
      return typeof answer === 'function' ? (answer as (a: unknown) => unknown)(args) : answer;
    },
  });
  const client = {
    ...Object.fromEntries(['market', 'order', 'trade', 'balance', 'asset', 'deposit', 'withdrawal', 'ledgerEntry', 'auditLog'].map((m) => [m, model(m)])),
    $queryRaw: async (strings: readonly string[], ...values: unknown[]) => { raw.push({ strings, values }); return results.raw ?? []; },
  };
  return { prisma: client as unknown as PrismaClient, calls, raw, last: () => calls.at(-1)! };
}

const none = { market: undefined, side: undefined, from: undefined, to: undefined };

describe('PrismaTradingRepo queries', () => {
  it('lists markets by symbol and finds an order by id', async () => {
    const { prisma, last } = fakePrisma();
    const repo = new PrismaTradingRepo(prisma);
    await repo.markets();
    expect(last()).toMatchObject({ model: 'market', method: 'findMany', args: { orderBy: { symbol: 'asc' } } });
    await repo.findOrder('o1');
    expect(last()).toMatchObject({ model: 'order', method: 'findUnique', args: { where: { id: 'o1' } } });
  });

  it('open orders: this user, open statuses, newest first, capped, optionally one market', async () => {
    const { prisma, last } = fakePrisma();
    const repo = new PrismaTradingRepo(prisma);
    await repo.openOrders('u1', undefined);
    expect(last().args).toEqual({ where: { userId: 'u1', status: { in: ['NEW', 'OPEN', 'PARTIALLY_FILLED'] } }, orderBy: { id: 'desc' }, take: 500 });
    await repo.openOrders('u1', 'SOL_USDT');
    expect(last().args.where).toMatchObject({ market: 'SOL_USDT' });
  });

  it('order history: finished statuses by default, a chosen status, filters, time range and cursor', async () => {
    const { prisma, last } = fakePrisma();
    const repo = new PrismaTradingRepo(prisma);
    await repo.orderHistory('u1', { ...none, status: undefined, before: undefined, limit: 26 });
    expect(last().args).toEqual({ where: { userId: 'u1', status: { in: ['FILLED', 'CANCELLED', 'REJECTED'] } }, orderBy: { id: 'desc' }, take: 26 });

    const from = new Date('2026-01-01T00:00:00Z');
    const to = new Date('2026-02-01T00:00:00Z');
    await repo.orderHistory('u1', { market: 'SOL_USDT', side: 'SELL', from, to, status: 'CANCELLED', before: 'cursor-id', limit: 10 });
    expect(last().args.where).toEqual({
      userId: 'u1', status: 'CANCELLED', market: 'SOL_USDT', side: 'SELL', createdAt: { gte: from, lte: to }, id: { lt: 'cursor-id' },
    });
    await repo.orderHistory('u1', { ...none, from, status: undefined, before: undefined, limit: 1 });
    expect(last().args.where).toMatchObject({ createdAt: { gte: from } });
    expect((last().args.where as { createdAt: object }).createdAt).not.toHaveProperty('lte');
  });

  it('own trades: either side of the trade, and with a side filter the user\'s side is the taker side or its opposite', async () => {
    const { prisma, last } = fakePrisma();
    const repo = new PrismaTradingRepo(prisma);
    await repo.myTrades('u1', { ...none, before: undefined, limit: 51 });
    expect(last().args).toEqual({ where: { AND: [{ OR: [{ makerUserId: 'u1' }, { takerUserId: 'u1' }] }] }, orderBy: { engineSeq: 'desc' }, take: 51 });

    await repo.myTrades('u1', { ...none, side: 'BUY', before: undefined, limit: 5 });
    expect((last().args.where as { AND: unknown[] }).AND[0]).toEqual({ OR: [{ takerUserId: 'u1', takerSide: 'BUY' }, { makerUserId: 'u1', takerSide: 'SELL' }] });
    await repo.myTrades('u1', { ...none, side: 'SELL', before: undefined, limit: 5 });
    expect((last().args.where as { AND: unknown[] }).AND[0]).toEqual({ OR: [{ takerUserId: 'u1', takerSide: 'SELL' }, { makerUserId: 'u1', takerSide: 'BUY' }] });

    const from = new Date('2026-01-01T00:00:00Z');
    await repo.myTrades('u1', { market: 'SOL_USDT', side: undefined, from, to: undefined, before: 99n, limit: 5 });
    expect((last().args.where as { AND: unknown[] }).AND).toEqual([
      { OR: [{ makerUserId: 'u1' }, { takerUserId: 'u1' }] }, { market: 'SOL_USDT' }, { createdAt: { gte: from } }, { engineSeq: { lt: 99n } },
    ]);
  });

  it('public trades and balances', async () => {
    const { prisma, last } = fakePrisma({
      'balance.findMany': [{ available: 1n, locked: 2n, asset: { symbol: 'USDT' } }, { available: 3n, locked: 4n, asset: { symbol: 'BTC' } }],
    });
    const repo = new PrismaTradingRepo(prisma);
    await repo.recentTrades('SOL_USDT', 50);
    expect(last().args).toMatchObject({ where: { market: 'SOL_USDT' }, orderBy: { engineSeq: 'desc' }, take: 50 });
    expect(await repo.balances('u1')).toEqual([{ asset: 'BTC', available: 3n, locked: 4n }, { asset: 'USDT', available: 1n, locked: 2n }]); // by symbol
  });

  it('candles: buckets by interval in SQL, then returns oldest first as bigint', async () => {
    const { prisma, raw } = fakePrisma({
      raw: [{ t: 1_700_000_900_000n, o: '110', h: '120', l: '100', c: '115', v: '7' }, { t: 1_700_000_000_000n, o: '100', h: '111', l: '99', c: '110', v: '9' }],
    });
    const rows = await new PrismaTradingRepo(prisma).klines('SOL_USDT', 900_000, 500);
    expect(rows.map((r) => r.t)).toEqual([1_700_000_000_000, 1_700_000_900_000]);
    expect(rows[0]).toEqual({ t: 1_700_000_000_000, o: 100n, h: 111n, l: 99n, c: 110n, v: 9n });
    expect(raw[0]!.values).toEqual([900_000, 900_000, 'SOL_USDT', 500]);
    const sql = raw[0]!.strings.join('?');
    expect(sql).toMatch(/GROUP BY 1/);
    expect(sql).toMatch(/ORDER BY 1 DESC/);
    expect(sql).toMatch(/ORDER BY "engineSeq" ASC/); // open is the first trade
    expect(sql).toMatch(/ORDER BY "engineSeq" DESC/); // close is the last
  });
});

describe('PrismaWalletRepo queries', () => {
  it('knows an asset only if it is active', async () => {
    const { prisma, last } = fakePrisma({ 'asset.findFirst': { id: 'a' } });
    expect(await new PrismaWalletRepo(prisma).assetExists('USDT')).toBe(true);
    expect(last().args).toMatchObject({ where: { symbol: 'USDT', isActive: true } });
    expect(await new PrismaWalletRepo(fakePrisma({ 'asset.findFirst': null }).prisma).assetExists('NOPE')).toBe(false);
  });

  it('creates and removes deposit rows, creates and finds withdrawals', async () => {
    const { prisma, calls } = fakePrisma();
    const repo = new PrismaWalletRepo(prisma);
    await repo.createDeposit({ id: 'd', userId: 'u', asset: 'USDT', amount: 5n });
    await repo.deleteDeposit('d');
    await repo.createWithdrawal({ id: 'w', userId: 'u', asset: 'USDT', amount: 5n });
    await repo.findWithdrawal('w');
    expect(calls.map((c) => `${c.model}.${c.method}`)).toEqual(['deposit.create', 'deposit.deleteMany', 'withdrawal.create', 'withdrawal.findUnique']);
    expect(calls[1]!.args).toEqual({ where: { id: 'd' } });
  });

  it('moves a withdrawal only from the allowed states, stamping the decision time on final ones', async () => {
    const { prisma, last } = fakePrisma({ 'withdrawal.updateMany': { count: 1 } });
    const repo = new PrismaWalletRepo(prisma);
    expect(await repo.transitionWithdrawal('w', ['PENDING'], 'APPROVED')).toBe(true);
    expect(last().args).toEqual({ where: { id: 'w', status: { in: ['PENDING'] } }, data: { status: 'APPROVED' } });
    await repo.transitionWithdrawal('w', ['APPROVED'], 'COMPLETED');
    expect((last().args.data as Record<string, unknown>).decidedAt).toBeInstanceOf(Date);
    await repo.transitionWithdrawal('w', ['PENDING'], 'REJECTED');
    expect((last().args.data as Record<string, unknown>).decidedAt).toBeInstanceOf(Date);
    expect(await new PrismaWalletRepo(fakePrisma({ 'withdrawal.updateMany': { count: 0 } }).prisma).transitionWithdrawal('w', ['PENDING'], 'APPROVED')).toBe(false);
  });

  it('pages deposits and withdrawals newest first, with a tie-break on id after the cursor', async () => {
    const { prisma, last } = fakePrisma({ 'deposit.findMany': [{ id: 'd', userId: 'u', asset: 'USDT', amount: 1n, createdAt: new Date(0) }] });
    const repo = new PrismaWalletRepo(prisma);
    const deposits = await repo.deposits('u', undefined, 11);
    expect(deposits[0]).toMatchObject({ id: 'd', status: 'COMPLETED' }); // a deposit row exists only once it is done
    expect(last().args).toEqual({ where: { userId: 'u' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 11 });
    const at = new Date('2026-01-01T00:00:00Z');
    await repo.withdrawals('u', { at, id: 'x' }, 11);
    expect(last().args.where).toEqual({ userId: 'u', OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: 'x' } }] });
  });

  it('the withdrawal queue is oldest first with the user\'s email; the audit log is newest first', async () => {
    const { prisma, last } = fakePrisma({
      'withdrawal.findMany': [{ id: 'w', userId: 'u', asset: 'USDT', amount: 1n, status: 'PENDING', createdAt: new Date(0), user: { email: 'a@b.co' } }],
      'auditLog.findMany': [{ id: 'a1' }],
    });
    const repo = new PrismaWalletRepo(prisma);
    const queue = await repo.withdrawalQueue('PENDING', 100);
    expect(queue[0]).toMatchObject({ id: 'w', email: 'a@b.co' });
    expect(queue[0]).not.toHaveProperty('user');
    expect(last().args).toMatchObject({ where: { status: 'PENDING' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 100 });
    expect(await repo.recentAudit(50)).toEqual([{ id: 'a1' }]);
    expect(last().args).toEqual({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50 });
  });

  it('markets: find, create, update', async () => {
    const { prisma, calls } = fakePrisma({ 'market.update': { symbol: 'SOL_USDT' } });
    const repo = new PrismaWalletRepo(prisma);
    await repo.findMarket('SOL_USDT');
    await repo.createMarket({ symbol: 'SOL_USDT' } as never);
    expect(await repo.updateMarket('SOL_USDT', { makerFeeBps: 5 })).toEqual({ symbol: 'SOL_USDT' });
    expect(calls.map((c) => `${c.model}.${c.method}`)).toEqual(['market.findUnique', 'market.create', 'market.update']);
    expect(calls[2]!.args).toEqual({ where: { symbol: 'SOL_USDT' }, data: { makerFeeBps: 5 } });
  });

  it('fee totals come from the fee account\'s ledger entries, summed per asset and sorted', async () => {
    const { prisma, last } = fakePrisma({
      'ledgerEntry.groupBy': [{ asset: 'USDT', _sum: { delta: 7n } }, { asset: 'SOL', _sum: { delta: null } }],
    });
    expect(await new PrismaWalletRepo(prisma).feeTotals()).toEqual([{ asset: 'SOL', total: 0n }, { asset: 'USDT', total: 7n }]);
    expect(last().args).toMatchObject({ by: ['asset'], where: { userId: 'system:fees' }, _sum: { delta: true } });
  });

  it('writes audit rows as given', async () => {
    const { prisma, last } = fakePrisma();
    await new PrismaWalletRepo(prisma).audit({ actorId: 'a', action: 'X', meta: { k: 1 } });
    expect(last()).toMatchObject({ model: 'auditLog', method: 'create', args: { data: { actorId: 'a', action: 'X', meta: { k: 1 } } } });
  });
});
