import { OrderType, RejectCode, Side, type Command } from '@cex/types';
import { lockForBuyLimit } from '@cex/money';
import { remainingQuantity, type EngineOrder } from '../book/index.js';
import { balanceDrafts, depthDelta, draft, str, type Draft } from './events.js';
import { crosses, matchTaker, type Fill, type StopReason, type Taker } from './match.js';
import { parsePlaceOrder } from './payload.js';
import type { EngineMarket, EngineState } from './state.js';
import type { MarketConfigState, PlaceOrderInput, ProcessContext } from './types.js';
import { validatePlace } from './validate.js';

function rejection(orderId: unknown, userId: unknown, market: unknown, rejectCode: RejectCode): Draft {
  return draft('ORDER_REJECTED', { orderId: orderId ?? null, userId: userId ?? null, market: market ?? null, rejectCode });
}

function rejectInput(input: PlaceOrderInput, code: RejectCode): Draft {
  return rejection(input.orderId, input.userId, input.market, code);
}

/** What section 5.2 step 3 locks for each order shape. */
function lockFor(input: PlaceOrderInput, config: MarketConfigState): { asset: string; amount: bigint } {
  if (input.type === OrderType.LIMIT) {
    const price = input.price as bigint;
    const quantity = input.quantity as bigint;
    return input.side === Side.BUY
      ? { asset: config.quoteAsset, amount: lockForBuyLimit(price, quantity) }
      : { asset: config.baseAsset, amount: quantity };
  }
  return input.side === Side.BUY
    ? { asset: config.quoteAsset, amount: input.quoteQuantity as bigint }
    : { asset: config.baseAsset, amount: input.quantity as bigint };
}

function remainingFields(taker: Taker): Record<string, string> {
  return taker.remaining !== null
    ? { remainingQuantity: str(taker.remaining) }
    : { remainingQuoteQuantity: str(taker.budget ?? 0n) };
}

function cancelled(input: PlaceOrderInput, taker: Taker, reason: string): Draft {
  return draft('ORDER_CANCELLED', {
    orderId: input.orderId, userId: input.userId, market: input.market, reason,
    filledQuantity: str(taker.filled), ...remainingFields(taker),
  });
}

function filledUpdate(input: PlaceOrderInput, taker: Taker): Draft {
  return draft('ORDER_UPDATED', {
    orderId: input.orderId, userId: input.userId, market: input.market, status: 'FILLED',
    filledQuantity: str(taker.filled), ...remainingFields(taker),
  });
}

export function placeOrder(state: EngineState, command: Command, ctx: ProcessContext): Draft[] {
  const input = parsePlaceOrder(command);
  if (!input) return [rejection(command.payload.orderId, command.userId, command.payload.market, RejectCode.INVALID_FLAGS)];

  const market: EngineMarket | undefined = state.markets.get(input.market);
  const code = validatePlace(input, market);
  if (code !== null || !market) return [rejectInput(input, code ?? RejectCode.MARKET_NOT_ACTIVE)];
  const { book, config } = market;
  if (book.get(input.orderId)) return [rejectInput(input, RejectCode.DUPLICATE_ORDER)];

  const lock = lockFor(input, config);
  if (!state.balances.lockForOrder({ orderId: input.orderId, userId: input.userId, asset: lock.asset, amount: lock.amount })) {
    return [rejectInput(input, RejectCode.INSUFFICIENT_FUNDS)];
  }

  const isLimit = input.type === OrderType.LIMIT;
  const limitPrice = isLimit ? (input.price as bigint) : null;
  const oppositeSide = input.side === Side.BUY ? Side.SELL : Side.BUY;

  if (input.postOnly && limitPrice !== null) {
    const best = (input.side === Side.BUY ? book.asks : book.bids).best();
    if (best && crosses(input.side, limitPrice, best.price)) {
      state.balances.releaseLock(input.orderId);
      return [rejectInput(input, RejectCode.POST_ONLY_WOULD_CROSS)];
    }
  }

  const drafts: Draft[] = [draft('ORDER_ACCEPTED', {
    orderId: input.orderId, userId: input.userId, market: input.market, side: input.side, type: input.type,
    price: input.price === undefined ? null : str(input.price),
    quantity: input.quantity === undefined ? null : str(input.quantity),
    quoteQuantity: input.quoteQuantity === undefined ? null : str(input.quoteQuantity),
    clientOrderId: input.clientOrderId ?? null, postOnly: input.postOnly, ioc: input.ioc,
  })];

  const marketBuy = !isLimit && input.side === Side.BUY;
  const taker: Taker = {
    orderId: input.orderId, userId: input.userId, side: input.side, limitPrice,
    remaining: marketBuy ? null : (input.quantity as bigint),
    budget: marketBuy ? (input.quoteQuantity as bigint) : null,
    filled: 0n,
  };

  // Maker price levels changed by trades, in the order they were first touched.
  const touchedMakerPrices = new Set<bigint>();
  const onFill = (fill: Fill): void => {
    drafts.push(draft('TRADE', {
      market: input.market, price: str(fill.price), quantity: str(fill.quantity), quoteAmount: str(fill.quoteAmount),
      makerOrderId: fill.makerOrderId, takerOrderId: input.orderId,
      makerUserId: fill.makerUserId, takerUserId: input.userId, takerSide: input.side,
    }));
    drafts.push(draft('ORDER_UPDATED', {
      orderId: fill.makerOrderId, userId: fill.makerUserId, market: input.market,
      status: fill.makerRemaining === 0n ? 'FILLED' : 'PARTIALLY_FILLED',
      filledQuantity: str(fill.makerFilled), remainingQuantity: str(fill.makerRemaining),
    }));
    state.balances.settleTrade({
      market: input.market, baseAsset: config.baseAsset, quoteAsset: config.quoteAsset,
      price: fill.price, quantity: fill.quantity, quoteAmount: fill.quoteAmount,
      makerOrderId: fill.makerOrderId, takerOrderId: input.orderId,
      makerUserId: fill.makerUserId, takerUserId: input.userId, takerSide: input.side,
      makerFeeBps: config.makerFeeBps, takerFeeBps: config.takerFeeBps, takerLimitPrice: limitPrice,
    });
    // A maker that is completely filled has nothing left to reserve; return any rounding dust.
    if (fill.makerRemaining === 0n) state.balances.releaseLock(fill.makerOrderId);
    touchedMakerPrices.add(fill.price);
  };

  let restedPrice: bigint | null = null;
  const stop: StopReason = matchTaker(book, taker, config.lotSize, onFill);

  if (stop === 'SELF_TRADE') {
    drafts.push(cancelled(input, taker, 'SELF_TRADE'));
  } else if (isLimit && taker.remaining === 0n) {
    drafts.push(filledUpdate(input, taker));
  } else if (isLimit && input.ioc) {
    drafts.push(cancelled(input, taker, 'IOC'));
  } else if (isLimit) {
    const resting: EngineOrder = {
      orderId: input.orderId, userId: input.userId, market: input.market, side: input.side, type: 'LIMIT',
      price: input.price as bigint, quantity: input.quantity as bigint, filled: taker.filled,
      engineSeq: ctx.engineSeq, postOnly: input.postOnly, ioc: input.ioc, lockedAmount: lock.amount,
    };
    book.add(resting);
    restedPrice = resting.price;
    drafts.push(draft('ORDER_PLACED', {
      orderId: input.orderId, userId: input.userId, market: input.market, side: input.side,
      price: str(resting.price), status: taker.filled > 0n ? 'PARTIALLY_FILLED' : 'OPEN',
      filledQuantity: str(taker.filled), remainingQuantity: str(remainingQuantity(resting)),
    }));
  } else if (marketBuy ? stop === 'BUDGET' && taker.filled > 0n : taker.remaining === 0n) {
    // A market order is done once it has spent what it could (buy) or sold everything (sell).
    drafts.push(filledUpdate(input, taker));
  } else {
    drafts.push(cancelled(input, taker, 'MARKET_REMAINDER'));
  }

  // Everything that is not resting in the book is finished, so whatever it still holds goes back to the user.
  if (restedPrice === null) state.balances.releaseLock(input.orderId);
  drafts.push(...balanceDrafts(state.balances));

  for (const price of touchedMakerPrices) drafts.push(depthDelta(book, input.market, oppositeSide, price));
  if (restedPrice !== null) drafts.push(depthDelta(book, input.market, input.side, restedPrice));
  return drafts;
}
