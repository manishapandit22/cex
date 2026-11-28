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

export interface PublicTradeRow { engineSeq: bigint; createdAt: Date; price: bigint; quantity: bigint; takerSide: string; }

/** One candle. `t` is the open time in ms, a multiple of the interval; all amounts are scaled. */
export interface KlineRow { t: number; o: bigint; h: bigint; l: bigint; c: bigint; v: bigint; }

/** Filters shared by the finished-order and own-trade lists. `from` and `to` are inclusive. */
export interface HistoryFilter { market: string | undefined; side: string | undefined; from: Date | undefined; to: Date | undefined; }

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
  orderHistory(userId: string, query: HistoryFilter & { before: string | undefined; limit: number; status: string | undefined }): Promise<OrderRow[]>;
  myTrades(userId: string, query: HistoryFilter & { before: bigint | undefined; limit: number }): Promise<TradeRow[]>;
  balances(userId: string): Promise<BalanceRow[]>;
  /** Newest first. */
  recentTrades(market: string, limit: number): Promise<PublicTradeRow[]>;
  /** Candles for a market, oldest first, at most `limit` of the most recent. Intervals with no trades have no candle. */
  klines(market: string, intervalMs: number, limit: number): Promise<KlineRow[]>;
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

  orderHistory(userId: string, query: HistoryFilter & { before: string | undefined; limit: number; status: string | undefined }): Promise<OrderRow[]> {
    return this.prisma.order.findMany({
      where: {
        userId,
        status: query.status ? (query.status as never) : { in: [...FINISHED_STATUSES] },
        ...(query.market ? { market: query.market } : {}),
        ...(query.side ? { side: query.side as never } : {}),
        ...(query.from || query.to ? { createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lte: query.to } : {}) } } : {}),
        ...(query.before ? { id: { lt: query.before } } : {}),
      },
      orderBy: { id: 'desc' },
      take: query.limit,
    });
  }

  myTrades(userId: string, query: HistoryFilter & { before: bigint | undefined; limit: number }): Promise<TradeRow[]> {
    const opposite = query.side === 'BUY' ? 'SELL' : 'BUY';
    return this.prisma.trade.findMany({
      where: {
        AND: [
          // The user's side: the taker's side when they took, the opposite when they made.
          query.side
            ? { OR: [{ takerUserId: userId, takerSide: query.side as never }, { makerUserId: userId, takerSide: opposite as never }] }
            : { OR: [{ makerUserId: userId }, { takerUserId: userId }] },
          ...(query.market ? [{ market: query.market }] : []),
          ...(query.from || query.to ? [{ createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lte: query.to } : {}) } }] : []),
          ...(query.before === undefined ? [] : [{ engineSeq: { lt: query.before } }]),
        ],
      },
      orderBy: { engineSeq: 'desc' },
      take: query.limit,
    });
  }

  recentTrades(market: string, limit: number): Promise<PublicTradeRow[]> {
    return this.prisma.trade.findMany({
      where: { market }, orderBy: { engineSeq: 'desc' }, take: limit,
      select: { engineSeq: true, createdAt: true, price: true, quantity: true, takerSide: true },
    });
  }

  async klines(market: string, intervalMs: number, limit: number): Promise<KlineRow[]> {
    // Bucket by integer division of the epoch milliseconds, so candles align to UTC like the live ones.
    // Open and close are the first and last trade by engine sequence; amounts come back as text to stay exact.
    const rows = await this.prisma.$queryRaw<Array<{ t: bigint; o: string; h: string; l: string; c: string; v: string }>>`
      SELECT (floor(extract(epoch FROM "createdAt") * 1000 / ${intervalMs}::bigint) * ${intervalMs}::bigint)::bigint AS t,
             (array_agg("price" ORDER BY "engineSeq" ASC))[1]::text AS o,
             max("price")::text AS h,
             min("price")::text AS l,
             (array_agg("price" ORDER BY "engineSeq" DESC))[1]::text AS c,
             sum("quantity")::text AS v
      FROM "Trade"
      WHERE "market" = ${market}
      GROUP BY 1
      ORDER BY 1 DESC
      LIMIT ${limit}::int`;
    return rows.reverse().map((row) => ({ t: Number(row.t), o: BigInt(row.o), h: BigInt(row.h), l: BigInt(row.l), c: BigInt(row.c), v: BigInt(row.v) }));
  }

  async balances(userId: string): Promise<BalanceRow[]> {
    const rows = await this.prisma.balance.findMany({ where: { userId }, include: { asset: { select: { symbol: true } } } });
    return rows.map((row) => ({ asset: row.asset.symbol, available: row.available, locked: row.locked }))
      .sort((a, b) => (a.asset < b.asset ? -1 : 1));
  }
}
