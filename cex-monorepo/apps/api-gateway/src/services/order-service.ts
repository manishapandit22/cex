import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { isMultipleOf, lockForBuyLimit, quoteAmount } from '@cex/money';
import { RejectCode, type Command } from '@cex/types';
import { AppError } from '../errors/app-error.js';
import type { PlaceOrderInput } from '../schemas/trading.js';
import { withinLimit } from '../util/rate-limit.js';
import { uuidv7 } from '../util/uuidv7.js';
import { FINISHED_STATUSES, type TradingRepo } from './trading-repo.js';
import type { MarketConfigCache } from './market-config-cache.js';
import type { SendResult } from './engine-client.js';

/** The part of EngineClient the service needs, so tests can stand in a real engine without Redis. */
export interface EngineSender {
  send(command: Command): Promise<SendResult>;
}

export interface OrderServiceDeps {
  engine: EngineSender;
  repo: TradingRepo;
  markets: MarketConfigCache;
  redis: Redis;
  /** Section 6.1: 20 order requests per second per user. */
  ordersPerSecond?: number;
  now?: () => number;
}

export interface ServiceResult {
  status: number;
  body: Record<string, unknown>;
}

const MESSAGES: Record<string, string> = {
  [RejectCode.INSUFFICIENT_FUNDS]: 'Not enough available balance for this order.',
  [RejectCode.MARKET_NOT_ACTIVE]: 'The market is not open for trading.',
  [RejectCode.INVALID_TICK]: 'Price is not a multiple of the market tick size.',
  [RejectCode.INVALID_LOT]: 'Quantity is not a multiple of the market lot size.',
  [RejectCode.BELOW_MIN_NOTIONAL]: 'Order value is below the market minimum.',
  [RejectCode.INVALID_FLAGS]: 'This combination of order fields is not allowed.',
  [RejectCode.POST_ONLY_WOULD_CROSS]: 'A post-only order would have taken liquidity.',
  [RejectCode.SELF_TRADE]: 'The order would have traded with your own resting order.',
  [RejectCode.DUPLICATE_ORDER]: 'This order id was already used.',
  [RejectCode.ORDER_NOT_FOUND]: 'Order not found, or it is already finished.',
  [RejectCode.NOT_OWNER]: 'Order belongs to another account.',
};

const reject = (code: string, status: number, details: Record<string, unknown> = {}): AppError =>
  new AppError(code, status, MESSAGES[code] ?? 'The engine rejected this request.', details);

/** The order model's field rules (spec 4.2), mirrored from the engine so a doomed order fails before the queue. */
function hasInvalidFlags(order: PlaceOrderInput): boolean {
  const price = order.price === undefined ? undefined : BigInt(order.price);
  const quantity = order.quantity === undefined ? undefined : BigInt(order.quantity);
  const quoteQuantity = order.quoteQuantity === undefined ? undefined : BigInt(order.quoteQuantity);
  if (order.postOnly && order.ioc) return true;
  if (order.type === 'LIMIT') {
    if (quoteQuantity !== undefined) return true;
    return price === undefined || quantity === undefined || price <= 0n || quantity <= 0n;
  }
  if (order.postOnly || price !== undefined) return true;
  if (order.side === 'BUY') return quantity !== undefined || quoteQuantity === undefined || quoteQuantity <= 0n;
  return quoteQuantity !== undefined || quantity === undefined || quantity <= 0n;
}

/** Engine rules for tick, lot and minimum notional. The engine stays the authority; this only saves a round trip. */
function precheck(order: PlaceOrderInput, tickSize: bigint, lotSize: bigint, minNotional: bigint): RejectCode | null {
  if (hasInvalidFlags(order)) return RejectCode.INVALID_FLAGS;
  if (order.type === 'LIMIT') {
    const price = BigInt(order.price as string);
    const quantity = BigInt(order.quantity as string);
    if (!isMultipleOf(price, tickSize)) return RejectCode.INVALID_TICK;
    if (!isMultipleOf(quantity, lotSize)) return RejectCode.INVALID_LOT;
    return quoteAmount(price, quantity) < minNotional ? RejectCode.BELOW_MIN_NOTIONAL : null;
  }
  if (order.side === 'BUY') return BigInt(order.quoteQuantity as string) < minNotional ? RejectCode.BELOW_MIN_NOTIONAL : null;
  return isMultipleOf(BigInt(order.quantity as string), lotSize) ? null : RejectCode.INVALID_LOT;
}

export class OrderService {
  private readonly ordersPerSecond: number;
  private readonly now: () => number;

  constructor(private readonly deps: OrderServiceDeps) {
    this.ordersPerSecond = deps.ordersPerSecond ?? 20;
    this.now = deps.now ?? Date.now;
  }

  private async throttle(userId: string): Promise<void> {
    if (!(await withinLimit(this.deps.redis, 'order', userId, this.ordersPerSecond, 1000))) {
      throw new AppError('RATE_LIMITED', 429, 'Too many order requests. Slow down.');
    }
  }

  async place(userId: string, input: PlaceOrderInput): Promise<ServiceResult> {
    await this.throttle(userId);
    const market = this.deps.markets.get(input.market);
    if (!market || market.status !== 'ACTIVE') throw reject(RejectCode.MARKET_NOT_ACTIVE, 422);

    const code = precheck(input, market.tickSize, market.lotSize, market.minNotional);
    if (code) throw reject(code, 422);

    // Advisory only: the projection can trail the engine by a few milliseconds, and the engine's own check is the
    // real one. It stops an order the account plainly cannot afford; with no balance row yet, the engine decides.
    const need = input.side === 'SELL'
      ? { asset: market.baseAsset, amount: BigInt(input.quantity as string) }
      : { asset: market.quoteAsset, amount: input.type === 'MARKET' ? BigInt(input.quoteQuantity as string) : lockForBuyLimit(BigInt(input.price as string), BigInt(input.quantity as string)) };
    // If Postgres cannot be reached the check is skipped: the engine does not depend on the database, so a database
    // outage must not stop trading, and the engine's own check still applies.
    const balances = await this.deps.repo.balances(userId).catch(() => []);
    const row = balances.find((balance) => balance.asset === need.asset);
    if (row && row.available < need.amount) {
      throw new AppError(RejectCode.INSUFFICIENT_FUNDS, 422, `Not enough available ${need.asset}.`, { asset: need.asset });
    }

    const orderId = uuidv7(this.now());
    const payload: Command['payload'] = {
      orderId, market: input.market, side: input.side, type: input.type, postOnly: input.postOnly, ioc: input.ioc,
      ...(input.price === undefined ? {} : { price: input.price }),
      ...(input.quantity === undefined ? {} : { quantity: input.quantity }),
      ...(input.quoteQuantity === undefined ? {} : { quoteQuantity: input.quoteQuantity }),
      ...(input.clientOrderId === undefined ? {} : { clientOrderId: input.clientOrderId }),
    };
    const result = await this.deps.engine.send({ commandId: randomUUID(), type: 'PLACE_ORDER', userId, ts: this.now(), payload });

    if (result.status === 'PENDING') return { status: 202, body: { orderId, status: 'PENDING' } };
    const { reply } = result;
    if (reply.status === 'REJECTED') {
      throw reject(reply.code ?? RejectCode.MARKET_NOT_ACTIVE, 422, { orderId: reply.order?.orderId ?? orderId });
    }
    // A repeated clientOrderId gets the original order back, so this is the engine's id, not the one made above.
    const order = reply.order;
    return { status: 201, body: { orderId: order?.orderId ?? orderId, status: order?.status ?? 'NEW', filledQuantity: order?.filledQuantity ?? '0' } };
  }

  async cancel(userId: string, orderId: string, marketHint: string | undefined): Promise<ServiceResult> {
    await this.throttle(userId);
    // Postgres is only a shortcut here. If it cannot be reached the cancel can still go to the engine, which knows
    // every order, provided the client says which market the order is in.
    let lookupFailed = false;
    const known = await this.deps.repo.findOrder(orderId).catch(() => { lookupFailed = true; return null; });
    if (lookupFailed && marketHint === undefined) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Cannot look up that order right now. Try again, or say which market it is in.');
    }
    // Another user's order looks the same as one that does not exist.
    if (known && known.userId !== userId) throw reject(RejectCode.ORDER_NOT_FOUND, 404);
    if (known && (FINISHED_STATUSES as readonly string[]).includes(known.status)) throw reject(RejectCode.ORDER_NOT_FOUND, 404);
    // An order placed a moment ago may not be projected yet; the client can say which market it is in.
    const market = known?.market ?? marketHint;
    if (!market) throw reject(RejectCode.ORDER_NOT_FOUND, 404);

    const result = await this.deps.engine.send({
      commandId: randomUUID(), type: 'CANCEL_ORDER', userId, ts: this.now(), payload: { orderId, market },
    });
    if (result.status === 'PENDING') return { status: 202, body: { orderId, status: 'PENDING' } };
    const { reply } = result;
    if (reply.status === 'REJECTED') {
      const code = reply.code ?? RejectCode.ORDER_NOT_FOUND;
      // Someone else's order is reported as missing, so the answer never confirms that an id exists.
      if (code === RejectCode.ORDER_NOT_FOUND || code === RejectCode.NOT_OWNER) throw reject(RejectCode.ORDER_NOT_FOUND, 404, { orderId });
      throw reject(code, 422, { orderId });
    }
    return { status: 200, body: { orderId, status: reply.order?.status ?? 'CANCELLED', filledQuantity: reply.order?.filledQuantity ?? '0' } };
  }
}
