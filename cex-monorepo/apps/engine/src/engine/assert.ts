import type { Book, PriceLevel } from '../book/index.js';
import { remainingQuantity } from '../book/index.js';

function checkLevel(level: PriceLevel, book: Book, label: string): number {
  let total = 0n;
  let count = 0;
  let previousSeq = -1n;
  for (const order of level.queue.iterate()) {
    if (order.price !== level.price) throw new Error(`${label}: order ${order.orderId} sits at the wrong level.`);
    if (order.engineSeq <= previousSeq) throw new Error(`${label}: time priority broken at ${level.price}.`);
    if (book.index.get(order.orderId)?.node.value !== order) throw new Error(`${label}: index out of sync for ${order.orderId}.`);
    previousSeq = order.engineSeq;
    total += remainingQuantity(order);
    count += 1;
  }
  if (count === 0) throw new Error(`${label}: empty level at ${level.price}.`);
  if (total !== level.totalQuantity) throw new Error(`${label}: level ${level.price} total ${level.totalQuantity} != ${total}.`);
  return count;
}

/** Debug-mode invariant check (ENGINE_ASSERT): no crossed book, exact level totals, consistent index. */
export function checkBook(book: Book, market: string): void {
  const bestBid = book.bids.best();
  const bestAsk = book.asks.best();
  if (bestBid && bestAsk && bestBid.price >= bestAsk.price) {
    throw new Error(`${market}: crossed book, bid ${bestBid.price} >= ask ${bestAsk.price}.`);
  }
  let orders = 0;
  for (const level of book.bids.all()) orders += checkLevel(level, book, `${market} bids`);
  for (const level of book.asks.all()) orders += checkLevel(level, book, `${market} asks`);
  if (orders !== book.index.size) throw new Error(`${market}: index has ${book.index.size} entries for ${orders} orders.`);
}
