import { Side } from '@cex/types';
import { SCALE, quoteAmount } from '@cex/money';
import type { Book } from '../book/index.js';

/** The incoming order while it is being matched. It rests in the book only if something is left. */
export interface Taker {
  orderId: string;
  userId: string;
  side: Side;
  /** Null for a market order, which accepts any price. */
  limitPrice: bigint | null;
  /** Quantity still to fill. Null for a market buy, which is limited by `budget` instead. */
  remaining: bigint | null;
  /** Quote budget still to spend. Non-null only for a market buy. */
  budget: bigint | null;
  filled: bigint;
}

export interface Fill {
  makerOrderId: string;
  makerUserId: string;
  /** Always the maker's price. */
  price: bigint;
  quantity: bigint;
  quoteAmount: bigint;
  makerFilled: bigint;
  makerRemaining: bigint;
}

/** Why matching stopped. */
export type StopReason = 'FILLED' | 'NO_CROSS' | 'BOOK_EMPTY' | 'BUDGET' | 'SELF_TRADE';

/** Whether a taker on `side` limited to `limitPrice` trades against a resting order at `makerPrice`. */
export function crosses(side: Side, limitPrice: bigint, makerPrice: bigint): boolean {
  return side === Side.BUY ? makerPrice <= limitPrice : makerPrice >= limitPrice;
}

/**
 * The single matching loop for both sides: the taker's side only decides which half of the book it
 * trades against and which direction counts as a cross. Best opposite price first, FIFO in a level,
 * always at the maker's price.
 */
export function matchTaker(book: Book, taker: Taker, lotSize: bigint, onFill: (fill: Fill) => void): StopReason {
  const opposite = taker.side === Side.BUY ? book.asks : book.bids;
  for (;;) {
    if (taker.remaining === 0n) return 'FILLED';
    if (taker.budget === 0n) return 'BUDGET';
    const level = opposite.best();
    if (!level) return 'BOOK_EMPTY';
    if (taker.limitPrice !== null && !crosses(taker.side, taker.limitPrice, level.price)) return 'NO_CROSS';
    const maker = level.queue.first!.value;
    if (maker.userId === taker.userId) return 'SELF_TRADE';

    let quantity = maker.quantity - maker.filled;
    if (taker.remaining !== null && taker.remaining < quantity) quantity = taker.remaining;
    if (taker.budget !== null) {
      const affordable = ((taker.budget * SCALE) / level.price / lotSize) * lotSize;
      if (affordable < quantity) quantity = affordable;
      if (quantity <= 0n) return 'BUDGET';
    }

    const quote = quoteAmount(level.price, quantity);
    const price = level.price;
    const makerOrderId = maker.orderId;
    const makerUserId = maker.userId;
    book.reduce(makerOrderId, quantity);
    taker.filled += quantity;
    if (taker.remaining !== null) taker.remaining -= quantity;
    if (taker.budget !== null) taker.budget -= quote;
    onFill({
      makerOrderId, makerUserId, price, quantity, quoteAmount: quote,
      makerFilled: maker.filled, makerRemaining: maker.quantity - maker.filled,
    });
  }
}
