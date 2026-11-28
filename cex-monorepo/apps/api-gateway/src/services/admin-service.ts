import { randomUUID } from 'node:crypto';
import type { Command } from '@cex/types';
import { AppError } from '../errors/app-error.js';
import type { z } from 'zod';
import type { createMarketSchema, updateMarketSchema } from '../schemas/wallet.js';
import type { MarketConfigCache } from './market-config-cache.js';
import type { EngineSender } from './order-service.js';
import type { MarketRow } from './trading-repo.js';
import type { WalletRepo, WithdrawalStatus } from './wallet-repo.js';

export interface AdminServiceDeps {
  engine: EngineSender;
  repo: WalletRepo;
  markets: MarketConfigCache;
  now?: () => number;
}

export interface AdminResult { ok: true; pending: boolean; [field: string]: unknown; }

/** Audit meta is JSON; scaled amounts are bigint, so they are written as the strings they travel as. */
const plain = (value: unknown): Record<string, unknown> =>
  JSON.parse(JSON.stringify(value, (_key, entry: unknown) => (typeof entry === 'bigint' ? entry.toString() : entry))) as Record<string, unknown>;

export const marketPayload = (m: MarketRow): Command['payload'] => ({
  symbol: m.symbol, baseAsset: m.baseAsset, quoteAsset: m.quoteAsset, tickSize: m.tickSize.toString(), lotSize: m.lotSize.toString(),
  minNotional: m.minNotional.toString(), makerFeeBps: String(m.makerFeeBps), takerFeeBps: String(m.takerFeeBps), status: m.status,
});

/**
 * Operator actions. Each sends its command to the engine first (the engine is the authority), then records the
 * change in Postgres, refreshes the market cache where markets changed, and writes one AuditLog row with the
 * actor and the values before and after. A rejected action changes nothing and writes no audit row.
 */
export class AdminService {
  private readonly now: () => number;

  constructor(private readonly deps: AdminServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Sends a command; true means the engine has not answered yet (the command is queued and will apply). */
  private async dispatch(type: Command['type'], actorId: string, payload: Command['payload']): Promise<boolean> {
    const result = await this.deps.engine.send({ commandId: randomUUID(), type, userId: actorId, ts: this.now(), payload });
    if (result.status === 'PENDING') return true;
    if (result.reply.status === 'REJECTED') throw new AppError(result.reply.code ?? 'REJECTED', 422, 'The engine rejected this action.');
    return false;
  }

  private audit(actorId: string, action: string, meta: unknown): Promise<void> {
    return this.deps.repo.audit({ actorId, action, meta: plain(meta) });
  }

  async createMarket(actorId: string, input: z.infer<typeof createMarketSchema>): Promise<AdminResult> {
    if (await this.deps.repo.findMarket(input.symbol)) throw new AppError('MARKET_EXISTS', 409, `Market ${input.symbol} already exists.`);
    const market: MarketRow = {
      ...input, tickSize: BigInt(input.tickSize), lotSize: BigInt(input.lotSize), minNotional: BigInt(input.minNotional), status: 'ACTIVE',
    };
    const pending = await this.dispatch('MARKET_CONFIG', actorId, marketPayload(market));
    await this.deps.repo.createMarket(market);
    await this.deps.markets.refresh();
    await this.audit(actorId, 'ADMIN_MARKET_CREATE', { symbol: market.symbol, before: null, after: market });
    return { ok: true, pending };
  }

  async updateMarket(actorId: string, input: z.infer<typeof updateMarketSchema>): Promise<AdminResult> {
    const before = await this.deps.repo.findMarket(input.symbol);
    if (!before) throw new AppError('MARKET_NOT_FOUND', 404, `Market ${input.symbol} does not exist.`);
    const changes: Partial<Omit<MarketRow, 'symbol'>> = {
      ...(input.tickSize === undefined ? {} : { tickSize: BigInt(input.tickSize) }),
      ...(input.lotSize === undefined ? {} : { lotSize: BigInt(input.lotSize) }),
      ...(input.minNotional === undefined ? {} : { minNotional: BigInt(input.minNotional) }),
      ...(input.makerFeeBps === undefined ? {} : { makerFeeBps: input.makerFeeBps }),
      ...(input.takerFeeBps === undefined ? {} : { takerFeeBps: input.takerFeeBps }),
    };
    const pending = await this.dispatch('MARKET_CONFIG', actorId, marketPayload({ ...before, ...changes }));
    const after = await this.deps.repo.updateMarket(input.symbol, changes);
    await this.deps.markets.refresh();
    await this.audit(actorId, 'ADMIN_MARKET_UPDATE', { symbol: input.symbol, before, after });
    return { ok: true, pending };
  }

  async setMarketStatus(actorId: string, symbol: string, status: 'ACTIVE' | 'HALTED'): Promise<AdminResult> {
    const before = await this.deps.repo.findMarket(symbol);
    if (!before) throw new AppError('MARKET_NOT_FOUND', 404, `Market ${symbol} does not exist.`);
    const pending = await this.dispatch(status === 'HALTED' ? 'HALT_MARKET' : 'RESUME_MARKET', actorId, { market: symbol });
    const after = await this.deps.repo.updateMarket(symbol, { status });
    await this.deps.markets.refresh();
    await this.audit(actorId, status === 'HALTED' ? 'ADMIN_MARKET_HALT' : 'ADMIN_MARKET_RESUME', { symbol, before: { status: before.status }, after: { status: after.status } });
    return { ok: true, pending };
  }

  /** Approving sends WITHDRAW_COMPLETE; rejecting sends WITHDRAW_REJECT and returns the funds to available. */
  async decideWithdrawal(actorId: string, id: string, decision: 'approve' | 'reject'): Promise<AdminResult> {
    const withdrawal = await this.deps.repo.findWithdrawal(id);
    if (!withdrawal) throw new AppError('WITHDRAWAL_NOT_FOUND', 404, 'Withdrawal not found.');
    const statusBefore = withdrawal.status; // read now: the row changes below
    // Claim it first: of two admins acting at once, only one gets past this line.
    const claimed = await this.deps.repo.transitionWithdrawal(id, ['PENDING'], decision === 'approve' ? 'APPROVED' : 'REJECTED');
    if (!claimed) throw new AppError('WITHDRAWAL_NOT_PENDING', 409, `Withdrawal is already ${withdrawal.status}.`);
    let pending: boolean;
    try {
      pending = await this.dispatch(decision === 'approve' ? 'WITHDRAW_COMPLETE' : 'WITHDRAW_REJECT', actorId, { withdrawalId: id });
    } catch (error) {
      await this.deps.repo.transitionWithdrawal(id, ['APPROVED', 'REJECTED'], 'PENDING');
      throw error;
    }
    if (decision === 'approve' && !pending) await this.deps.repo.transitionWithdrawal(id, ['APPROVED'], 'COMPLETED');
    await this.audit(actorId, decision === 'approve' ? 'ADMIN_WITHDRAWAL_APPROVE' : 'ADMIN_WITHDRAWAL_REJECT', {
      withdrawalId: id, userId: withdrawal.userId, asset: withdrawal.asset, amount: withdrawal.amount,
      before: { status: statusBefore }, after: { status: decision === 'approve' ? (pending ? 'APPROVED' : 'COMPLETED') : 'REJECTED' },
    });
    return { ok: true, pending };
  }

  async withdrawals(status: WithdrawalStatus, limit: number): Promise<Array<Record<string, unknown>>> {
    return (await this.deps.repo.withdrawalQueue(status, limit)).map((row) => ({
      id: row.id, userId: row.userId, email: row.email, asset: row.asset, amount: row.amount.toString(), status: row.status, createdAt: row.createdAt.toISOString(),
    }));
  }

  async recentAudit(limit: number): Promise<Array<Record<string, unknown>>> {
    return (await this.deps.repo.recentAudit(limit)).map((row) => ({
      id: row.id, actorId: row.actorId, action: row.action, meta: row.meta, createdAt: row.createdAt.toISOString(),
    }));
  }

  async fees(): Promise<Array<{ asset: string; total: string }>> {
    return (await this.deps.repo.feeTotals()).map(({ asset, total }) => ({ asset, total: total.toString() }));
  }
}
