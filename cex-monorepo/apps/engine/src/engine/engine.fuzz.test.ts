import { describe, expect, it } from 'vitest';
import type { Command, Event } from '@cex/types';
import { remainingQuantity } from '../book/index.js';
import { amt, createRng, Harness, SYMBOL } from '../test-utils/harness.js';
import { checkBook } from './index.js';

const SCALE = 10n ** 8n;
const TICK = 1_000_000n; // 0.01
const LOT = 100_000n; // 0.001
const USERS = ['u0', 'u1', 'u2', 'u3', 'u4'];

/** Builds a seeded stream of valid-looking commands against one market. */
function createGenerator(seed: number) {
  const rng = createRng(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(rng() * items.length)]!;
  const placed: Array<{ id: string; user: string }> = [];
  let counter = 0;
  let halted = false;

  return function next(h: Harness): Command {
    counter += 1;
    const roll = rng();
    const user = pick(USERS);
    const id = `o${counter}`;
    // Prices cluster in 21 ticks so that orders cross often.
    const price = (99_90n + BigInt(Math.floor(rng() * 21))) * TICK;
    const quantity = BigInt(1000 + Math.floor(rng() * 4000)) * LOT;

    if (roll < 0.55) {
      const flags = rng();
      placed.push({ id, user });
      return h.command('PLACE_ORDER', {
        orderId: id, market: SYMBOL, side: rng() < 0.5 ? 'BUY' : 'SELL', type: 'LIMIT',
        price: price.toString(), quantity: quantity.toString(),
        ...(flags < 0.1 ? { ioc: true } : flags < 0.2 ? { postOnly: true } : {}),
      }, user);
    }
    if (roll < 0.65) {
      placed.push({ id, user });
      return h.command('PLACE_ORDER', {
        orderId: id, market: SYMBOL, side: 'BUY', type: 'MARKET', quoteQuantity: (BigInt(50 + Math.floor(rng() * 450)) * SCALE).toString(),
      }, user);
    }
    if (roll < 0.75) {
      placed.push({ id, user });
      return h.command('PLACE_ORDER', {
        orderId: id, market: SYMBOL, side: 'SELL', type: 'MARKET', quantity: quantity.toString(),
      }, user);
    }
    if (roll < 0.97 && placed.length > 0) {
      const target = pick(placed);
      const asUser = rng() < 0.1 ? 'intruder' : target.user;
      return h.command('CANCEL_ORDER', { orderId: target.id, market: SYMBOL }, asUser);
    }
    halted = !halted;
    return h.command(halted ? 'HALT_MARKET' : 'RESUME_MARKET', { market: SYMBOL });
  };
}

function totalAt(h: Harness, side: string, price: bigint): bigint {
  const levels = side === 'BUY' ? h.book().bids : h.book().asks;
  const level = levels.getLevel(price);
  if (!level) return 0n;
  let sum = 0n;
  for (const order of level.queue.iterate()) sum += remainingQuantity(order);
  return sum;
}

describe('engine fuzz', () => {
  it('keeps the book uncrossed and level totals exact over 100,000 random commands', () => {
    const h = new Harness();
    const next = createGenerator(20260101);
    let lastSeq = 0n;
    let trades = 0;
    for (let i = 0; i < 100_000; i += 1) {
      const events = h.run(next(h));
      for (const event of events) {
        const seq = BigInt(event.engineSeq);
        if (seq <= lastSeq) throw new Error(`Sequence went backwards at command ${i}.`);
        lastSeq = seq;
        if (event.type === 'TRADE') trades += 1;
        if (event.type === 'DEPTH_DELTA') {
          const total = totalAt(h, event.data.side as string, BigInt(event.data.price as string));
          if (BigInt(event.data.quantity as string) !== total) throw new Error(`Depth delta disagrees with the book at command ${i}.`);
        }
      }
      const bid = h.book().bids.best();
      const ask = h.book().asks.best();
      if (bid && ask && bid.price >= ask.price) throw new Error(`Crossed book after command ${i}.`);
      if (i % 1000 === 0) checkBook(h.book(), SYMBOL);
    }
    checkBook(h.book(), SYMBOL);
    expect(trades).toBeGreaterThan(10_000);
    expect(h.book().size).toBeGreaterThan(0);
  }, 120_000);

  it('produces identical events and book state when the same commands are replayed', () => {
    const run = () => {
      const h = new Harness();
      const next = createGenerator(7);
      const events: Event[] = [];
      for (let i = 0; i < 5000; i += 1) events.push(...h.run(next(h)));
      return { events: JSON.stringify(events), book: JSON.stringify(h.book().snapshot()), seq: h.state.seq };
    };
    const first = run();
    const second = run();
    expect(second.events).toBe(first.events);
    expect(second.book).toBe(first.book);
    expect(second.seq).toBe(first.seq);
    expect(first.events.length).toBeGreaterThan(1000);
  });

  it('never moves more value than the orders allowed', () => {
    // Every trade must be at a price inside the generated range and a lot multiple.
    const h = new Harness();
    const next = createGenerator(99);
    for (let i = 0; i < 20_000; i += 1) {
      for (const event of h.run(next(h))) {
        if (event.type !== 'TRADE') continue;
        const price = BigInt(event.data.price as string);
        const quantity = BigInt(event.data.quantity as string);
        expect(price >= 99_90n * TICK && price <= 100_10n * TICK).toBe(true);
        expect(quantity > 0n && quantity % LOT === 0n).toBe(true);
        expect(BigInt(event.data.quoteAmount as string)).toBe((price * quantity) / SCALE);
      }
    }
    expect(amt('1')).toBe(SCALE.toString());
  });
});
