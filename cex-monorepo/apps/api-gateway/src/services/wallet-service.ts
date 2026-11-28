import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { Command, EngineReply } from '@cex/types';
import { AppError } from '../errors/app-error.js';
import type { MoveFundsInput } from '../schemas/wallet.js';
import { KEY } from '@cex/types';
import type { EngineSender } from './order-service.js';
import type { MoneyMove, WalletRepo } from './wallet-repo.js';

export interface WalletServiceDeps {
  engine: EngineSender;
  repo: WalletRepo;
  redis: Redis;
  /** DEV_DEPOSIT_MAX: the most one request may deposit, and the most one user may deposit per UTC day. */
  depositMax: bigint;
  now?: () => number;
}

export interface ServiceResult { status: number; body: Record<string, unknown>; }

const balanceOf = (reply: EngineReply): Record<string, unknown> => (reply.balance ? { balance: reply.balance } : {});

export class WalletService {
  private readonly now: () => number;

  constructor(private readonly deps: WalletServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  private command(type: Command['type'], userId: string, payload: Command['payload']): Command {
    return { commandId: randomUUID(), type, userId, ts: this.now(), payload };
  }

  /** The daily cap is per user and per asset, counted by UTC day. */
  private dailyKey(userId: string, asset: string): string {
    return KEY.rl('deposit', `${userId}:${asset}:${new Date(this.now()).toISOString().slice(0, 10)}`);
  }

  /** Adds to today's total and says whether it is still within the cap. Callers undo it with `release`. */
  private async reserve(userId: string, asset: string, amount: bigint): Promise<boolean> {
    const key = this.dailyKey(userId, asset);
    const results = await this.deps.redis.multi().incrby(key, amount.toString()).pexpire(key, 2 * 24 * 60 * 60 * 1000).exec();
    return BigInt(String(results?.[0]?.[1] ?? '0')) <= this.deps.depositMax;
  }

  private async release(userId: string, asset: string, amount: bigint): Promise<void> {
    await this.deps.redis.decrby(this.dailyKey(userId, asset), amount.toString());
  }

  async deposit(userId: string, input: MoveFundsInput): Promise<ServiceResult> {
    const amount = BigInt(input.amount);
    if (!(await this.deps.repo.assetExists(input.asset))) throw new AppError('UNKNOWN_ASSET', 422, `Unknown asset ${input.asset}.`);
    if (amount > this.deps.depositMax) {
      throw new AppError('DEPOSIT_LIMIT_EXCEEDED', 422, 'Amount is above the per-request deposit limit.', { max: this.deps.depositMax.toString() });
    }
    if (!(await this.reserve(userId, input.asset, amount))) {
      await this.release(userId, input.asset, amount);
      throw new AppError('DAILY_DEPOSIT_LIMIT_EXCEEDED', 422, 'This would exceed your daily deposit limit.', { max: this.deps.depositMax.toString() });
    }

    const depositId = randomUUID();
    await this.deps.repo.createDeposit({ id: depositId, userId, asset: input.asset, amount });
    const undo = async (): Promise<void> => {
      await this.deps.repo.deleteDeposit(depositId);
      await this.release(userId, input.asset, amount);
    };
    let result;
    try {
      result = await this.deps.engine.send(this.command('DEPOSIT', userId, { depositId, asset: input.asset, amount: input.amount }));
    } catch (error) {
      await undo();
      throw error;
    }
    // Slow engine: the command is queued and will be applied, so the deposit stands.
    if (result.status === 'PENDING') return { status: 202, body: { depositId, status: 'PENDING' } };
    if (result.reply.status === 'REJECTED') {
      await undo();
      throw new AppError(result.reply.code ?? 'DEPOSIT_REJECTED', 422, 'The deposit was rejected.');
    }
    return { status: 201, body: { depositId, status: 'COMPLETED', ...balanceOf(result.reply) } };
  }

  async withdraw(userId: string, input: MoveFundsInput): Promise<ServiceResult> {
    if (!(await this.deps.repo.assetExists(input.asset))) throw new AppError('UNKNOWN_ASSET', 422, `Unknown asset ${input.asset}.`);
    const withdrawalId = randomUUID();
    await this.deps.repo.createWithdrawal({ id: withdrawalId, userId, asset: input.asset, amount: BigInt(input.amount) });
    let result;
    try {
      result = await this.deps.engine.send(this.command('WITHDRAW_REQUEST', userId, { withdrawalId, asset: input.asset, amount: input.amount }));
    } catch (error) {
      await this.deps.repo.transitionWithdrawal(withdrawalId, ['PENDING'], 'REJECTED');
      throw error;
    }
    if (result.status === 'PENDING') return { status: 202, body: { withdrawalId, status: 'PENDING' } };
    if (result.reply.status === 'REJECTED') {
      await this.deps.repo.transitionWithdrawal(withdrawalId, ['PENDING'], 'REJECTED');
      const code = result.reply.code ?? 'WITHDRAWAL_REJECTED';
      throw new AppError(code, 422, code === 'INSUFFICIENT_FUNDS' ? `Not enough available ${input.asset}.` : 'The withdrawal was rejected.', { withdrawalId });
    }
    return { status: 201, body: { withdrawalId, status: 'PENDING', ...balanceOf(result.reply) } };
  }

  /** Deposits and withdrawals together, newest first. The cursor is `<createdAt ms>.<id>`. */
  async history(userId: string, cursor: string | undefined, limit: number): Promise<{ items: Array<Record<string, unknown>>; nextCursor: string | null }> {
    let before: { at: Date; id: string } | undefined;
    if (cursor !== undefined) {
      const match = /^(\d{1,15})\.([0-9a-f-]{36})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (!match) throw new AppError('INVALID_CURSOR', 400, 'The cursor is not valid.');
      before = { at: new Date(Number(match[1])), id: match[2] as string };
    }
    const [deposits, withdrawals] = await Promise.all([
      this.deps.repo.deposits(userId, before, limit + 1), this.deps.repo.withdrawals(userId, before, limit + 1),
    ]);
    const tag = (type: 'DEPOSIT' | 'WITHDRAWAL') => (row: MoneyMove) => ({ type, row });
    const merged = [...deposits.map(tag('DEPOSIT')), ...withdrawals.map(tag('WITHDRAWAL'))]
      .sort((a, b) => b.row.createdAt.getTime() - a.row.createdAt.getTime() || (a.row.id < b.row.id ? 1 : -1));
    const page = merged.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map(({ type, row }) => ({ type, id: row.id, asset: row.asset, amount: row.amount.toString(), status: row.status, createdAt: row.createdAt.toISOString() })),
      nextCursor: merged.length > limit && last ? Buffer.from(`${last.row.createdAt.getTime()}.${last.row.id}`).toString('base64url') : null,
    };
  }
}
