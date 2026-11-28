import type { PrismaClient } from '@cex/db';

export interface MarketRow {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  tickSize: bigint;
  lotSize: bigint;
  minNotional: bigint;
  makerFeeBps: number;
  takerFeeBps: number;
  status: string;
}

export interface OrderRow {
  id: string;
  clientOrderId: string | null;
  userId: string;
  market: string;
  side: string;
  type: string;
  price: bigint | null;
  quantity: bigint;
  quoteQuantity: bigint | null;
  filledQuantity: bigint;
  status: string;
  postOnly: boolean;
  ioc: boolean;
  rejectReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TradeRow {
  engineSeq: bigint;
  createdAt: Date;
  market: string;
  price: bigint;
  quantity: bigint;
  makerOrderId: string;
  takerOrderId: string;
  makerUserId: string;
  takerUserId: string;
  takerSide: string;
  makerFee: bigint;
  takerFee: bigint;
}

export interface BalanceRow {
  asset: string;
  available: bigint;
  locked: bigint;
}

export const OPEN_STATUSES = ['NEW', 'OPEN', 'PARTIALLY_FILLED'] as const;
export const FINISHED_STATUSES = ['FILLED', 'CANCELLED', 'REJECTED'] as const;

/**
 * What the trading routes read. These are the Postgres projection the DB worker writes, so every read can be
 * a few milliseconds behind the engine.
 *
 * Pagination fetches `limit` rows after the cursor and the route asks for one extra to learn whether there is a
 * next page. Orders page on their id (UUIDv7, so id order is creation order); trades on their engine sequence.
 */
export interface TradingRepo {
  markets(): Promise<MarketRow[]>;
  findOrder(orderId: string): Promise<OrderRow | null>;
  openOrders(userId: string, market: string | undefined): Promise<OrderRow[]>;
  orderHistory(userId: string, query: { market: string | undefined; before: string | undefined; limit: number }): Promise<OrderRow[]>;
  myTrades(userId: string, query: { market: string | undefined; before: bigint | undefined; limit: number }): Promise<TradeRow[]>;
  balances(userId: string): Promise<BalanceRow[]>;
}

export class PrismaTradingRepo implements TradingRepo {
  constructor(private readonly prisma: PrismaClient) {}

  markets(): Promise<MarketRow[]> {
    return this.prisma.market.findMany({ orderBy: { symbol: 'asc' } });
  }

  findOrder(orderId: string): Promise<OrderRow | null> {
    return this.prisma.order.findUnique({ where: { id: orderId } });
  }

  openOrders(userId: string, market: string | undefined): Promise<OrderRow[]> {
    return this.prisma.order.findMany({
      where: { userId, status: { in: [...OPEN_STATUSES] }, ...(market ? { market } : {}) },
      orderBy: { id: 'desc' },
      take: 500,
    });
  }

  orderHistory(userId: string, query: { market: string | undefined; before: string | undefined; limit: number }): Promise<OrderRow[]> {
    return this.prisma.order.findMany({
      where: {
        userId, status: { in: [...FINISHED_STATUSES] },
        ...(query.market ? { market: query.market } : {}),
        ...(query.before ? { id: { lt: query.before } } : {}),
      },
      orderBy: { id: 'desc' },
      take: query.limit,
    });
  }

  myTrades(userId: string, query: { market: string | undefined; before: bigint | undefined; limit: number }): Promise<TradeRow[]> {
    return this.prisma.trade.findMany({
      where: {
        OR: [{ makerUserId: userId }, { takerUserId: userId }],
        ...(query.market ? { market: query.market } : {}),
        ...(query.before === undefined ? {} : { engineSeq: { lt: query.before } }),
      },
      orderBy: { engineSeq: 'desc' },
      take: query.limit,
    });
  }

  async balances(userId: string): Promise<BalanceRow[]> {
    const rows = await this.prisma.balance.findMany({ where: { userId }, include: { asset: { select: { symbol: true } } } });
    return rows.map((row) => ({ asset: row.asset.symbol, available: row.available, locked: row.locked }))
      .sort((a, b) => (a.asset < b.asset ? -1 : 1));
  }
}
