import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import type { RouteRegistry } from '../openapi.js';
import {
  balanceDto, cancelQuery, marketDto, myTradesQuery, openOrdersQuery, orderDto, orderHistoryQuery, orderIdParams, paged, placeOrderResponse,
  placeOrderSchema, tradeDto,
} from '../schemas/trading.js';
import type { MarketConfigCache } from '../services/market-config-cache.js';
import type { OrderService } from '../services/order-service.js';
import type { OrderRow, TradeRow, TradingRepo } from '../services/trading-repo.js';

export interface TradingRouteDeps {
  registry: RouteRegistry;
  orders: OrderService;
  repo: TradingRepo;
  markets: MarketConfigCache;
}

const iso = (date: Date): string => date.toISOString();

function toOrder(row: OrderRow) {
  return {
    orderId: row.id, clientOrderId: row.clientOrderId, market: row.market, side: row.side, type: row.type,
    price: row.price?.toString() ?? null, quantity: row.quantity.toString(), quoteQuantity: row.quoteQuantity?.toString() ?? null,
    filledQuantity: row.filledQuantity.toString(), status: row.status, postOnly: row.postOnly, ioc: row.ioc,
    rejectReason: row.rejectReason, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
  };
}

/** The trade as the user sees it: their side, their role, and the fee they paid. */
function toTrade(row: TradeRow, userId: string) {
  const taker = row.takerUserId === userId;
  const takerSide = row.takerSide;
  return {
    tradeId: row.engineSeq.toString(), market: row.market, price: row.price.toString(), quantity: row.quantity.toString(),
    side: taker ? takerSide : takerSide === 'BUY' ? 'SELL' : 'BUY', role: taker ? 'TAKER' : 'MAKER',
    fee: (taker ? row.takerFee : row.makerFee).toString(), orderId: taker ? row.takerOrderId : row.makerOrderId, createdAt: iso(row.createdAt),
  };
}

const encodeCursor = (value: string): string => Buffer.from(value).toString('base64url');
function decodeCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!/^[0-9a-f-]{36}$|^\d{1,30}$/.test(text)) throw new AppError('INVALID_CURSOR', 400, 'The cursor is not valid.');
  return text;
}

/** Rows come back with one extra when there is a next page; that row is dropped and its predecessor becomes the cursor. */
function page<T>(rows: T[], limit: number, key: (row: T) => string): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? encodeCursor(key(items[items.length - 1] as T)) : null };
}

const userId = (request: FastifyRequest): string => request.user.sub;
const toDate = (value: string | undefined): Date | undefined => (value === undefined ? undefined : new Date(value));

export function tradingRoutes(app: FastifyInstance, deps: TradingRouteDeps): void {
  const { registry, orders, repo, markets } = deps;
  const send = (reply: FastifyReply, result: { status: number; body: unknown }): FastifyReply => reply.code(result.status).send(result.body);

  registry.define(app, {
    method: 'get', path: '/api/v1/markets', summary: 'Market settings', tags: ['markets'], auth: 'public',
    responses: { 200: { description: 'Markets', schema: z.object({ markets: z.array(marketDto) }) } },
  }, async () => ({
    markets: markets.list().map((m) => ({
      symbol: m.symbol, baseAsset: m.baseAsset, quoteAsset: m.quoteAsset, tickSize: m.tickSize.toString(), lotSize: m.lotSize.toString(),
      minNotional: m.minNotional.toString(), makerFeeBps: m.makerFeeBps, takerFeeBps: m.takerFeeBps, status: m.status,
    })),
  }));

  registry.define(app, {
    method: 'post', path: '/api/v1/order', summary: 'Place an order', tags: ['orders'], auth: 'jwt', body: placeOrderSchema,
    responses: {
      201: { description: 'Engine answered', schema: placeOrderResponse },
      202: { description: 'Engine is slow; the order is queued and will still be processed', schema: placeOrderResponse },
    },
  }, async (request, reply) => send(reply, await orders.place(userId(request), placeOrderSchema.parse(request.body))));

  registry.define(app, {
    method: 'get', path: '/api/v1/order/:orderId', summary: 'Order status', tags: ['orders'], auth: 'jwt', params: orderIdParams,
    responses: { 200: { description: 'The order', schema: orderDto }, 404: { description: 'No such order for this account' } },
  }, async (request) => {
    const { orderId } = orderIdParams.parse(request.params);
    const row = await repo.findOrder(orderId);
    if (!row || row.userId !== userId(request)) throw new AppError('ORDER_NOT_FOUND', 404, 'Order not found.');
    return toOrder(row);
  });

  registry.define(app, {
    method: 'delete', path: '/api/v1/order/:orderId', summary: 'Cancel an order', tags: ['orders'], auth: 'jwt',
    params: orderIdParams, query: cancelQuery,
    responses: {
      200: { description: 'Cancelled', schema: placeOrderResponse },
      202: { description: 'Engine is slow; the cancel is queued', schema: placeOrderResponse },
      404: { description: 'No such open order for this account' },
    },
  }, async (request, reply) => {
    const { orderId } = orderIdParams.parse(request.params);
    const { market } = cancelQuery.parse(request.query);
    return send(reply, await orders.cancel(userId(request), orderId, market));
  });

  registry.define(app, {
    method: 'get', path: '/api/v1/orders/open', summary: 'Open orders', tags: ['orders'], auth: 'jwt', query: openOrdersQuery,
    responses: { 200: { description: 'Open orders, newest first', schema: z.object({ orders: z.array(orderDto) }) } },
  }, async (request) => {
    const { market } = openOrdersQuery.parse(request.query);
    return { orders: (await repo.openOrders(userId(request), market)).map(toOrder) };
  });

  registry.define(app, {
    method: 'get', path: '/api/v1/orders/history', summary: 'Finished orders', tags: ['orders'], auth: 'jwt', query: orderHistoryQuery,
    responses: { 200: { description: 'A page of filled, cancelled and rejected orders, newest first', schema: paged(orderDto, 'orders') } },
  }, async (request) => {
    const query = orderHistoryQuery.parse(request.query);
    const rows = await repo.orderHistory(userId(request), {
      market: query.market, side: query.side, status: query.status, from: toDate(query.from), to: toDate(query.to),
      before: decodeCursor(query.cursor), limit: query.limit + 1,
    });
    const { items, nextCursor } = page(rows, query.limit, (row) => row.id);
    return { orders: items.map(toOrder), nextCursor };
  });

  registry.define(app, {
    method: 'get', path: '/api/v1/trades/mine', summary: 'Own trades', tags: ['trades'], auth: 'jwt', query: myTradesQuery,
    responses: { 200: { description: 'A page of trades, newest first', schema: paged(tradeDto, 'trades') } },
  }, async (request) => {
    const query = myTradesQuery.parse(request.query);
    const cursor = decodeCursor(query.cursor);
    const rows = await repo.myTrades(userId(request), {
      market: query.market, side: query.side, from: toDate(query.from), to: toDate(query.to), before: cursor === undefined ? undefined : BigInt(cursor), limit: query.limit + 1,
    });
    const { items, nextCursor } = page(rows, query.limit, (row) => row.engineSeq.toString());
    return { trades: items.map((row) => toTrade(row, userId(request))), nextCursor };
  });

  registry.define(app, {
    method: 'get', path: '/api/v1/balances', summary: 'Balances', tags: ['wallet'], auth: 'jwt',
    responses: { 200: { description: 'Available and locked per asset. Read from the projection, so it can trail the engine by milliseconds.', schema: z.object({ balances: z.array(balanceDto) }) } },
  }, async (request) => ({
    balances: (await repo.balances(userId(request))).map((b) => ({ asset: b.asset, available: b.available.toString(), locked: b.locked.toString() })),
  }));
}
