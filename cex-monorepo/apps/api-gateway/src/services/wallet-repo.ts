import type { PrismaClient } from '@cex/db';
import type { MarketRow } from './trading-repo.js';

export type WithdrawalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'COMPLETED';

export interface MoneyMove {
  id: string;
  userId: string;
  asset: string;
  amount: bigint;
  status: string;
  createdAt: Date;
}

export interface QueuedWithdrawal extends MoneyMove { email: string | null; }
export interface AuditRow { id: string; actorId: string | null; action: string; meta: unknown; createdAt: Date; }

/** The Postgres side of wallet and admin operations. */
export interface WalletRepo {
  assetExists(symbol: string): Promise<boolean>;
  createDeposit(row: { id: string; userId: string; asset: string; amount: bigint }): Promise<void>;
  deleteDeposit(id: string): Promise<void>;
  createWithdrawal(row: { id: string; userId: string; asset: string; amount: bigint }): Promise<void>;
  findWithdrawal(id: string): Promise<MoneyMove | null>;
  /** Moves a withdrawal between states only if it is in `from` now; returns whether it did. This is the claim that stops two admins acting on one request. */
  transitionWithdrawal(id: string, from: WithdrawalStatus[], to: WithdrawalStatus): Promise<boolean>;
  deposits(userId: string, before: { at: Date; id: string } | undefined, limit: number): Promise<MoneyMove[]>;
  withdrawals(userId: string, before: { at: Date; id: string } | undefined, limit: number): Promise<MoneyMove[]>;
  findMarket(symbol: string): Promise<MarketRow | null>;
  createMarket(market: MarketRow): Promise<void>;
  updateMarket(symbol: string, changes: Partial<Omit<MarketRow, 'symbol'>>): Promise<MarketRow>;
  /** Withdrawals in a state, oldest first (the order an operator works through them). */
  withdrawalQueue(status: WithdrawalStatus, limit: number): Promise<QueuedWithdrawal[]>;
  /** Newest first. */
  recentAudit(limit: number): Promise<AuditRow[]>;
  /** Total of FEE ledger entries credited to the fee account, per asset. */
  feeTotals(): Promise<Array<{ asset: string; total: bigint }>>;
  audit(entry: { actorId: string; action: string; meta: Record<string, unknown> }): Promise<void>;
}

const FEE_ACCOUNT = 'system:fees';

export class PrismaWalletRepo implements WalletRepo {
  constructor(private readonly prisma: PrismaClient) {}

  async assetExists(symbol: string): Promise<boolean> {
    return (await this.prisma.asset.findFirst({ where: { symbol, isActive: true }, select: { id: true } })) !== null;
  }

  async createDeposit(row: { id: string; userId: string; asset: string; amount: bigint }): Promise<void> {
    await this.prisma.deposit.create({ data: row });
  }

  async deleteDeposit(id: string): Promise<void> {
    await this.prisma.deposit.deleteMany({ where: { id } });
  }

  async createWithdrawal(row: { id: string; userId: string; asset: string; amount: bigint }): Promise<void> {
    await this.prisma.withdrawal.create({ data: row });
  }

  async findWithdrawal(id: string): Promise<MoneyMove | null> {
    return this.prisma.withdrawal.findUnique({ where: { id } });
  }

  async transitionWithdrawal(id: string, from: WithdrawalStatus[], to: WithdrawalStatus): Promise<boolean> {
    const done = to === 'COMPLETED' || to === 'REJECTED';
    const result = await this.prisma.withdrawal.updateMany({
      where: { id, status: { in: from } },
      data: { status: to, ...(done ? { decidedAt: new Date() } : {}) },
    });
    return result.count === 1;
  }

  private page(before: { at: Date; id: string } | undefined) {
    return before ? { OR: [{ createdAt: { lt: before.at } }, { createdAt: before.at, id: { lt: before.id } }] } : {};
  }

  deposits(userId: string, before: { at: Date; id: string } | undefined, limit: number): Promise<MoneyMove[]> {
    return this.prisma.deposit.findMany({ where: { userId, ...this.page(before) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit })
      .then((rows) => rows.map((row) => ({ ...row, status: 'COMPLETED' })));
  }

  withdrawals(userId: string, before: { at: Date; id: string } | undefined, limit: number): Promise<MoneyMove[]> {
    return this.prisma.withdrawal.findMany({ where: { userId, ...this.page(before) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit });
  }

  async withdrawalQueue(status: WithdrawalStatus, limit: number): Promise<QueuedWithdrawal[]> {
    const rows = await this.prisma.withdrawal.findMany({
      where: { status }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: limit, include: { user: { select: { email: true } } },
    });
    return rows.map(({ user, ...row }) => ({ ...row, email: user.email }));
  }

  recentAudit(limit: number): Promise<AuditRow[]> {
    return this.prisma.auditLog.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit });
  }

  findMarket(symbol: string): Promise<MarketRow | null> {
    return this.prisma.market.findUnique({ where: { symbol } });
  }

  async createMarket(market: MarketRow): Promise<void> {
    await this.prisma.market.create({ data: market as never });
  }

  async updateMarket(symbol: string, changes: Partial<Omit<MarketRow, 'symbol'>>): Promise<MarketRow> {
    return this.prisma.market.update({ where: { symbol }, data: changes as never });
  }

  async feeTotals(): Promise<Array<{ asset: string; total: bigint }>> {
    const rows = await this.prisma.ledgerEntry.groupBy({ by: ['asset'], where: { userId: FEE_ACCOUNT }, _sum: { delta: true } });
    return rows.map((row) => ({ asset: row.asset, total: row._sum.delta ?? 0n })).sort((a, b) => (a.asset < b.asset ? -1 : 1));
  }

  async audit(entry: { actorId: string; action: string; meta: Record<string, unknown> }): Promise<void> {
    await this.prisma.auditLog.create({ data: entry as never });
  }
}
