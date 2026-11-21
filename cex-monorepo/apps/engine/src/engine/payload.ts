import { MarketStatus, OrderType, Side, type Command } from '@cex/types';
import type { MarketConfigState, PlaceOrderInput } from './types.js';

const SCALED = /^\d+$/;
const INVALID = Symbol('invalid');
type Payload = Command['payload'];

function scaled(payload: Payload, key: string): bigint | undefined | typeof INVALID {
  const value = payload[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !SCALED.test(value)) return INVALID;
  return BigInt(value);
}

function text(payload: Payload, key: string): string | undefined | typeof INVALID {
  const value = payload[key];
  if (value === undefined) return undefined;
  return typeof value === 'string' && value.length > 0 ? value : INVALID;
}

function flag(payload: Payload, key: string): boolean | typeof INVALID {
  const value = payload[key];
  if (value === undefined) return false;
  return typeof value === 'boolean' ? value : INVALID;
}

/** Returns null when the payload is malformed; the caller rejects it as INVALID_FLAGS. */
export function parsePlaceOrder(command: Command): PlaceOrderInput | null {
  const { payload, userId } = command;
  if (!userId) return null;
  const orderId = text(payload, 'orderId');
  const market = text(payload, 'market');
  const clientOrderId = text(payload, 'clientOrderId');
  const price = scaled(payload, 'price');
  const quantity = scaled(payload, 'quantity');
  const quoteQuantity = scaled(payload, 'quoteQuantity');
  const postOnly = flag(payload, 'postOnly');
  const ioc = flag(payload, 'ioc');
  const side = payload.side === 'BUY' ? Side.BUY : payload.side === 'SELL' ? Side.SELL : null;
  const type = payload.type === 'LIMIT' ? OrderType.LIMIT : payload.type === 'MARKET' ? OrderType.MARKET : null;
  if (orderId === undefined || orderId === INVALID || market === undefined || market === INVALID) return null;
  if (clientOrderId === INVALID || clientOrderId !== undefined && clientOrderId.length > 36) return null;
  if (price === INVALID || quantity === INVALID || quoteQuantity === INVALID) return null;
  if (postOnly === INVALID || ioc === INVALID || side === null || type === null) return null;
  return { orderId, userId, market, side, type, price, quantity, quoteQuantity, clientOrderId, postOnly, ioc };
}

export function parseMarketConfig(payload: Payload): MarketConfigState | null {
  const symbol = text(payload, 'symbol');
  const baseAsset = text(payload, 'baseAsset');
  const quoteAsset = text(payload, 'quoteAsset');
  const tickSize = scaled(payload, 'tickSize');
  const lotSize = scaled(payload, 'lotSize');
  const minNotional = scaled(payload, 'minNotional');
  const makerFee = payload.makerFeeBps;
  const takerFee = payload.takerFeeBps;
  const status = payload.status;
  if (typeof symbol !== 'string' || typeof baseAsset !== 'string' || typeof quoteAsset !== 'string') return null;
  if (typeof tickSize !== 'bigint' || typeof lotSize !== 'bigint' || typeof minNotional !== 'bigint') return null;
  if (tickSize <= 0n || lotSize <= 0n) return null;
  if (typeof makerFee !== 'string' || !SCALED.test(makerFee) || typeof takerFee !== 'string' || !SCALED.test(takerFee)) return null;
  if (typeof status !== 'string' || !(Object.values(MarketStatus) as string[]).includes(status)) return null;
  return {
    symbol, baseAsset, quoteAsset, tickSize, lotSize, minNotional,
    makerFeeBps: Number(makerFee), takerFeeBps: Number(takerFee), status: status as MarketStatus,
  };
}

export function marketSymbol(payload: Payload): string | undefined {
  const value = text(payload, 'market');
  return typeof value === 'string' ? value : undefined;
}

export function orderIdOf(payload: Payload): string | undefined {
  const value = text(payload, 'orderId');
  return typeof value === 'string' ? value : undefined;
}
