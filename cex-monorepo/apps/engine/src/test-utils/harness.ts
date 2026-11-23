import { toScaled } from '@cex/money';
import type { Command, CommandType, Event } from '@cex/types';
import type { Book } from '../book/index.js';
import { createState, processCommand, StubBalanceManager, type CreateStateOptions, type EngineState } from '../engine/index.js';

export const SYMBOL = 'SOL_USDT';
export type Payload = Record<string, string | boolean>;

/** Human decimal ("0.5") to the scaled-integer string used on the wire. */
export const amt = (value: string): string => toScaled(value).toString();

export interface OrderFields {
  price?: string;
  quantity?: string;
  quoteQuantity?: string;
  ioc?: boolean;
  postOnly?: boolean;
  clientOrderId?: string;
  commandId?: string;
  market?: string;
}

/** Drives the engine the way the runner will: it owns the sequence counter and the clock. */
export class Harness {
  readonly state: EngineState;
  nextSeq = 1n;
  now = 1_700_000_000_000;
  lastReplayed = false;
  private counter = 0;

  constructor(options: CreateStateOptions = {}, configure = true) {
    this.state = createState({ balances: new StubBalanceManager(), ...options });
    if (configure) this.configure();
  }

  book(symbol = SYMBOL): Book {
    return this.state.markets.get(symbol)!.book;
  }

  command(type: CommandType, payload: Payload, userId?: string, commandId?: string): Command {
    this.counter += 1;
    return {
      commandId: commandId ?? `c${this.counter}`, type, ts: this.now, payload,
      ...(userId === undefined ? {} : { userId }),
    };
  }

  run(command: Command): Event[] {
    const result = processCommand(this.state, command, { engineSeq: this.nextSeq, now: this.now });
    this.lastReplayed = result.replayed;
    if (!result.replayed) this.nextSeq += BigInt(result.events.length);
    return result.events;
  }

  send(type: CommandType, payload: Payload, userId?: string, commandId?: string): Event[] {
    return this.run(this.command(type, payload, userId, commandId));
  }

  configure(overrides: Payload = {}): Event[] {
    return this.send('MARKET_CONFIG', {
      symbol: SYMBOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'),
      minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE', ...overrides,
    });
  }

  place(userId: string, orderId: string, side: string, type: string, fields: OrderFields = {}): Event[] {
    const payload: Payload = { orderId, market: fields.market ?? SYMBOL, side, type };
    if (fields.price !== undefined) payload.price = amt(fields.price);
    if (fields.quantity !== undefined) payload.quantity = amt(fields.quantity);
    if (fields.quoteQuantity !== undefined) payload.quoteQuantity = amt(fields.quoteQuantity);
    if (fields.ioc !== undefined) payload.ioc = fields.ioc;
    if (fields.postOnly !== undefined) payload.postOnly = fields.postOnly;
    if (fields.clientOrderId !== undefined) payload.clientOrderId = fields.clientOrderId;
    return this.send('PLACE_ORDER', payload, userId, fields.commandId);
  }

  limit(userId: string, orderId: string, side: 'BUY' | 'SELL', price: string, quantity: string, extra: OrderFields = {}): Event[] {
    return this.place(userId, orderId, side, 'LIMIT', { price, quantity, ...extra });
  }

  marketBuy(userId: string, orderId: string, quoteQuantity: string, extra: OrderFields = {}): Event[] {
    return this.place(userId, orderId, 'BUY', 'MARKET', { quoteQuantity, ...extra });
  }

  marketSell(userId: string, orderId: string, quantity: string, extra: OrderFields = {}): Event[] {
    return this.place(userId, orderId, 'SELL', 'MARKET', { quantity, ...extra });
  }

  cancel(userId: string, orderId: string, market = SYMBOL): Event[] {
    return this.send('CANCEL_ORDER', { orderId, market }, userId);
  }

  halt(): Event[] { return this.send('HALT_MARKET', { market: SYMBOL }); }
  resume(): Event[] { return this.send('RESUME_MARKET', { market: SYMBOL }); }
}

export const types = (events: Event[]): string[] => events.map((event) => event.type);
export const ofType = (events: Event[], type: string): Event[] => events.filter((event) => event.type === type);

/** Small deterministic generator for fuzz tests (mulberry32). */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
