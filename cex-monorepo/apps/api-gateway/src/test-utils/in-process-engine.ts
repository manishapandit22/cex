import type { Command } from '@cex/types';
import { createState, processCommand, type EngineState } from '../../../engine/src/engine/index.js';
import { buildReply } from '../../../engine/src/runner/reply.js';
import { MemoryStore } from '../../../db-worker/src/store.js';
import { toOperations } from '../../../db-worker/src/project.js';
import type { SendResult } from '../services/engine-client.js';
import type { EngineSender } from '../services/order-service.js';
import type { BalanceRow, HistoryFilter, KlineRow, MarketRow, OrderRow, PublicTradeRow, TradeRow, TradingRepo } from '../services/trading-repo.js';
import type { AuditRow, MoneyMove, QueuedWithdrawal, WalletRepo, WithdrawalStatus } from '../services/wallet-repo.js';

/**
 * The real engine and the real DB-worker projection, in one process and without Redis or Postgres: a command goes
 * through processCommand, the events it makes are projected into a MemoryStore, and the reply is built the way the
 * runner builds it. It is what lets the route tests exercise whole order lifecycles.
 */
export class InProcessEngine implements EngineSender {
  readonly state: EngineState = createState();
  readonly store = new MemoryStore();
  readonly commands: Command[] = [];
  /** 'pending' makes send() answer as if the engine were too slow (the command is still processed). */
  mode: 'normal' | 'pending' = 'normal';
  delayMs = 0;
  private clock = 1_700_000_000_000;

  async send(command: Command): Promise<SendResult> {
    this.commands.push(command);
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    this.clock += 1;
    const result = processCommand(this.state, command, { engineSeq: this.state.seq + 1n, now: this.clock });
    await this.store.apply(toOperations(result.events));
    if (this.mode === 'pending') return { status: 'PENDING', commandId: command.commandId };
    return { status: 'REPLIED', reply: buildReply(command, result.events, this.state.seq) };
  }

  /** Test shortcut for commands a test sends straight to the engine (market setup, deposits). */
  async run(command: Omit<Command, 'commandId' | 'ts'>): Promise<void> {
    await this.send({ commandId: `inject-${this.commands.length}`, ts: this.clock, ...command });
  }
}

/** A TradingRepo over the projection MemoryStore. */
export class MemoryTradingRepo implements TradingRepo {
  constructor(private readonly engine: InProcessEngine) {}

  async markets(): Promise<MarketRow[]> {
    return [...this.engine.state.markets.values()].map(({ config }) => ({ ...config, status: config.status as string }));
  }

  private orders(): OrderRow[] {
    return [...this.engine.store.orders.values()].map((o) => ({
      id: o.id, clientOrderId: (o.clientOrderId as string | null) ?? null, userId: o.userId, market: o.market as string,
      side: o.side as string, type: o.type as string, price: (o.price as bigint | null) ?? null, quantity: o.quantity as bigint,
      quoteQuantity: (o.quoteQuantity as bigint | null) ?? null, filledQuantity: o.filledQuantity, status: o.status,
      postOnly: o.postOnly as boolean, ioc: o.ioc as boolean, rejectReason: o.rejectReason, createdAt: new Date(o.at as number), updatedAt: new Date(o.at as number),
    }));
  }

  async findOrder(orderId: string): Promise<OrderRow | null> {
    return this.orders().find((order) => order.id === orderId) ?? null;
  }

  async openOrders(userId: string, market: string | undefined): Promise<OrderRow[]> {
    return this.orders()
      .filter((o) => o.userId === userId && ['NEW', 'OPEN', 'PARTIALLY_FILLED'].includes(o.status) && (!market || o.market === market))
      .sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  private inRange(at: Date, q: HistoryFilter): boolean {
    return (!q.from || at >= q.from) && (!q.to || at <= q.to);
  }

  async orderHistory(userId: string, q: HistoryFilter & { before: string | undefined; limit: number; status: string | undefined }): Promise<OrderRow[]> {
    return this.orders()
      .filter((o) => o.userId === userId && (q.status ? o.status === q.status : ['FILLED', 'CANCELLED', 'REJECTED'].includes(o.status))
        && (!q.market || o.market === q.market) && (!q.side || o.side === q.side) && this.inRange(o.createdAt, q)
        && (q.before === undefined || o.id < q.before))
      .sort((a, b) => (a.id < b.id ? 1 : -1))
      .slice(0, q.limit);
  }

  async myTrades(userId: string, q: HistoryFilter & { before: bigint | undefined; limit: number }): Promise<TradeRow[]> {
    return [...this.engine.store.trades.values()]
      .map((t): TradeRow => ({
        engineSeq: t.engineSeq as bigint, createdAt: new Date(t.at as number), market: t.market as string, price: t.price as bigint, quantity: t.quantity as bigint,
        makerOrderId: t.makerOrderId, takerOrderId: t.takerOrderId, makerUserId: t.makerUserId, takerUserId: t.takerUserId,
        takerSide: t.takerSide as string, makerFee: t.makerFee, takerFee: t.takerFee,
      }))
      .filter((t) => (t.makerUserId === userId || t.takerUserId === userId) && (!q.market || t.market === q.market)
        && this.inRange(t.createdAt, q)
        && (!q.side || (t.takerUserId === userId ? t.takerSide === q.side : t.takerSide !== q.side))
        && (q.before === undefined || t.engineSeq < q.before))
      .sort((a, b) => (a.engineSeq < b.engineSeq ? 1 : -1))
      .slice(0, q.limit);
  }

  private marketTrades(market: string): Array<{ engineSeq: bigint; at: number; price: bigint; quantity: bigint; takerSide: string }> {
    return [...this.engine.store.trades.values()]
      .filter((t) => t.market === market)
      .map((t) => ({ engineSeq: t.engineSeq as bigint, at: t.at as number, price: t.price as bigint, quantity: t.quantity as bigint, takerSide: t.takerSide as string }))
      .sort((a, b) => (a.engineSeq < b.engineSeq ? -1 : 1));
  }

  async recentTrades(market: string, limit: number): Promise<PublicTradeRow[]> {
    return this.marketTrades(market).reverse().slice(0, limit)
      .map((t) => ({ engineSeq: t.engineSeq, createdAt: new Date(t.at), price: t.price, quantity: t.quantity, takerSide: t.takerSide }));
  }

  async klines(market: string, intervalMs: number, limit: number): Promise<KlineRow[]> {
    const candles = new Map<number, KlineRow>();
    for (const t of this.marketTrades(market)) {
      const start = Math.floor(t.at / intervalMs) * intervalMs;
      const candle = candles.get(start);
      if (!candle) candles.set(start, { t: start, o: t.price, h: t.price, l: t.price, c: t.price, v: t.quantity });
      else {
        if (t.price > candle.h) candle.h = t.price;
        if (t.price < candle.l) candle.l = t.price;
        candle.c = t.price;
        candle.v += t.quantity;
      }
    }
    return [...candles.values()].sort((a, b) => a.t - b.t).slice(-limit);
  }

  async balances(userId: string): Promise<BalanceRow[]> {
    return [...this.engine.store.balances]
      .filter(([key]) => key.startsWith(`${userId}|`))
      .map(([key, row]) => ({ asset: key.split('|')[1] as string, available: row.available, locked: row.locked }))
      .sort((a, b) => (a.asset < b.asset ? -1 : 1));
  }
}

/**
 * A WalletRepo in memory. Markets are read from the engine, which is the authority in tests: by the time the service
 * writes the row the engine has already applied the same change, so create and update only report what it holds.
 */
export class MemoryWalletRepo implements WalletRepo {
  readonly assets = new Set(['USDT', 'SOL']);
  readonly depositRows: MoneyMove[] = [];
  readonly withdrawalRows: MoneyMove[] = [];
  readonly audits: Array<{ actorId: string; action: string; meta: Record<string, unknown>; id: string; createdAt: Date }> = [];
  private tick = 0;

  constructor(private readonly engine: InProcessEngine) {}

  async assetExists(symbol: string): Promise<boolean> { return this.assets.has(symbol); }

  private row(r: { id: string; userId: string; asset: string; amount: bigint }, status: string): MoneyMove {
    this.tick += 1;
    return { ...r, status, createdAt: new Date(1_700_000_000_000 + this.tick * 1000) };
  }

  async createDeposit(r: { id: string; userId: string; asset: string; amount: bigint }): Promise<void> { this.depositRows.push(this.row(r, 'COMPLETED')); }
  async deleteDeposit(id: string): Promise<void> {
    const at = this.depositRows.findIndex((d) => d.id === id);
    if (at >= 0) this.depositRows.splice(at, 1);
  }
  async createWithdrawal(r: { id: string; userId: string; asset: string; amount: bigint }): Promise<void> { this.withdrawalRows.push(this.row(r, 'PENDING')); }
  async findWithdrawal(id: string): Promise<MoneyMove | null> { return this.withdrawalRows.find((w) => w.id === id) ?? null; }
  async transitionWithdrawal(id: string, from: WithdrawalStatus[], to: WithdrawalStatus): Promise<boolean> {
    const row = this.withdrawalRows.find((w) => w.id === id);
    if (!row || !from.includes(row.status as WithdrawalStatus)) return false;
    row.status = to;
    return true;
  }

  private page(rows: MoneyMove[], userId: string, before: { at: Date; id: string } | undefined, limit: number): MoneyMove[] {
    return rows.filter((r) => r.userId === userId
      && (!before || r.createdAt < before.at || (r.createdAt.getTime() === before.at.getTime() && r.id < before.id)))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1)).slice(0, limit);
  }
  async deposits(userId: string, before: { at: Date; id: string } | undefined, limit: number): Promise<MoneyMove[]> { return this.page(this.depositRows, userId, before, limit); }
  async withdrawals(userId: string, before: { at: Date; id: string } | undefined, limit: number): Promise<MoneyMove[]> { return this.page(this.withdrawalRows, userId, before, limit); }

  async findMarket(symbol: string): Promise<MarketRow | null> {
    const m = this.engine.state.markets.get(symbol);
    return m ? { ...m.config, status: m.config.status as string } : null;
  }
  async createMarket(): Promise<void> {}
  async updateMarket(symbol: string): Promise<MarketRow> { return (await this.findMarket(symbol))!; }

  async feeTotals(): Promise<Array<{ asset: string; total: bigint }>> {
    const totals = new Map<string, bigint>();
    for (const entry of this.engine.store.ledger.values()) {
      if (entry.userId === 'system:fees') totals.set(entry.asset as string, (totals.get(entry.asset as string) ?? 0n) + entry.delta);
    }
    return [...totals].map(([asset, total]) => ({ asset, total })).sort((a, b) => (a.asset < b.asset ? -1 : 1));
  }

  async audit(entry: { actorId: string; action: string; meta: Record<string, unknown> }): Promise<void> {
    this.tick += 1;
    this.audits.push({ ...entry, id: `audit-${this.audits.length + 1}`, createdAt: new Date(1_700_000_000_000 + this.tick * 1000) });
  }

  async withdrawalQueue(status: WithdrawalStatus, limit: number): Promise<QueuedWithdrawal[]> {
    return this.withdrawalRows.filter((w) => w.status === status).slice(0, limit).map((w) => ({ ...w, email: `${w.userId.slice(0, 4)}@example.test` }));
  }

  async recentAudit(limit: number): Promise<AuditRow[]> {
    return [...this.audits].reverse().slice(0, limit).map((a) => ({ id: a.id, actorId: a.actorId, action: a.action, meta: a.meta, createdAt: a.createdAt }));
  }
}
