import { RejectCode, type Command } from '@cex/types';
import { remainingQuantity } from '../book/index.js';
import { balanceDrafts, depthDelta, draft, str, type Draft } from './events.js';
import { marketSymbol, orderIdOf } from './payload.js';
import type { EngineState } from './state.js';

function rejection(orderId: string | undefined, userId: string | undefined, market: string | undefined, code: RejectCode): Draft {
  return draft('ORDER_REJECTED', { orderId: orderId ?? null, userId: userId ?? null, market: market ?? null, rejectCode: code });
}

/** Section 5.4. Allowed while a market is halted. */
export function cancelOrder(state: EngineState, command: Command): Draft[] {
  const orderId = orderIdOf(command.payload);
  const symbol = marketSymbol(command.payload);
  const market = symbol === undefined ? undefined : state.markets.get(symbol);
  const order = orderId === undefined ? undefined : market?.book.get(orderId);
  if (!market || !order) return [rejection(orderId, command.userId, symbol, RejectCode.ORDER_NOT_FOUND)];
  if (order.userId !== command.userId) return [rejection(orderId, command.userId, symbol, RejectCode.NOT_OWNER)];

  market.book.remove(order.orderId);
  state.balances.releaseLock(order.orderId);
  return [
    draft('ORDER_CANCELLED', {
      orderId: order.orderId, userId: order.userId, market: order.market, reason: 'USER',
      filledQuantity: str(order.filled), remainingQuantity: str(remainingQuantity(order)),
    }),
    ...balanceDrafts(state.balances),
    depthDelta(market.book, order.market, order.side, order.price),
  ];
}
