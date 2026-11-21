import { MarketStatus, OrderType, RejectCode, Side } from '@cex/types';
import { isMultipleOf, quoteAmount } from '@cex/money';
import type { EngineMarket } from './state.js';
import type { PlaceOrderInput } from './types.js';

/** Flag combinations and missing or zero fields from the order model (spec section 4.2). */
function hasInvalidFlags(order: PlaceOrderInput): boolean {
  const { type, side, price, quantity, quoteQuantity, postOnly, ioc } = order;
  if (postOnly && ioc) return true;
  if (type === OrderType.LIMIT) {
    if (quoteQuantity !== undefined) return true;
    return price === undefined || quantity === undefined || price <= 0n || quantity <= 0n;
  }
  if (postOnly || price !== undefined) return true;
  if (side === Side.BUY) return quantity !== undefined || quoteQuantity === undefined || quoteQuantity <= 0n;
  return quoteQuantity !== undefined || quantity === undefined || quantity <= 0n;
}

/** Returns the rejection code for an order, or null when it is acceptable. */
export function validatePlace(order: PlaceOrderInput, market: EngineMarket | undefined): RejectCode | null {
  if (!market || market.config.status !== MarketStatus.ACTIVE) return RejectCode.MARKET_NOT_ACTIVE;
  if (hasInvalidFlags(order)) return RejectCode.INVALID_FLAGS;
  const { tickSize, lotSize, minNotional } = market.config;
  if (order.type === OrderType.LIMIT) {
    const price = order.price as bigint;
    const quantity = order.quantity as bigint;
    if (!isMultipleOf(price, tickSize)) return RejectCode.INVALID_TICK;
    if (!isMultipleOf(quantity, lotSize)) return RejectCode.INVALID_LOT;
    if (quoteAmount(price, quantity) < minNotional) return RejectCode.BELOW_MIN_NOTIONAL;
    return null;
  }
  if (order.side === Side.BUY) {
    return (order.quoteQuantity as bigint) < minNotional ? RejectCode.BELOW_MIN_NOTIONAL : null;
  }
  // A market sell has no price, so only the lot size can be checked.
  return isMultipleOf(order.quantity as bigint, lotSize) ? null : RejectCode.INVALID_LOT;
}
