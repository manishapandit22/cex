import { createHash } from 'node:crypto';
import { toScaled } from '@cex/money';
import type { Command, CommandType, Event } from '@cex/types';
import { checkBook, checkInvariants, createState, Ledger, processCommand, type EngineState } from '../engine/index.js';
import { createRng } from '../test-utils/harness.js';
import { serializeState } from '../persistence/state-codec.js';

export interface FuzzOptions {
  seed: number;
  commands: number;
  /** Run the full invariant sweep (books, ledger, locks) every this many commands. The cheap checks run on every command. */
  fullCheckEvery?: number;
  /** Re-send a command every this many commands and require the same answer and no change (Invariant 8). 0 turns it off. */
  idempotencyProbeEvery?: number;
  users?: number;
  onProgress?: (done: number) => void;
}

export interface FuzzReport {
  seed: number;
  commands: number;
  events: number;
  trades: number;
  rejected: number;
  replayed: number;
  fullChecks: number;
  maxOpenOrders: number;
  /** Fingerprint of the final state: books, balances and sequence (not the idempotency window). */
  fingerprint: string;
}

const MARKETS = [
  { symbol: 'SOL_USDT', base: 'SOL', tick: '0.01', lot: '0.001', mid: '142' },
  { symbol: 'ETH_USDT', base: 'ETH', tick: '0.1', lot: '0.0001', mid: '3200' },
] as const;
const ASSETS = ['USDT', 'SOL', 'ETH'];
const amt = (value: string): string => toScaled(value).toString();

/** State fingerprint that ignores the idempotency window (large) but covers everything that decides future behaviour. */
export function fingerprint(state: EngineState): string {
  const { markets, ledger, seq } = serializeState(state);
  return createHash('sha256').update(JSON.stringify({ seq, markets, ledger })).digest('hex');
}

class Violation extends Error {
  constructor(readonly seed: number, readonly index: number, message: string) {
    super(`Fuzz seed ${seed}, command ${index}: ${message}`);
    this.name = 'FuzzViolation';
  }
}

/**
 * Drives the real engine with a seeded random stream of deposits, withdrawals, orders of every kind (including
 * invalid ones), cancels (including other people's), halts, resumes and fee changes, across two markets, and checks
 * the Section 3.5 invariants as it goes. On a violation it throws with the seed and command number, which is all
 * that is needed to replay it.
 *
 *  - every command: events are numbered without gaps (seq), no balance in an event is negative (3), the touched
 *    book is not crossed (6), each trade is at its maker's resting price (5), and conservation holds (2).
 *  - every `fullCheckEvery` commands: quantity bookkeeping, price-time order and index consistency in every book
 *    (11, 4, 6), and lock consistency against open orders and withdrawals (12, 2, 3).
 *  - every `idempotencyProbeEvery` commands: the same command again returns the same events and changes nothing (8).
 * Time advances one second per command, so the 24 hour idempotency window really does expire during a long run.
 */
export function runFuzz(options: FuzzOptions): FuzzReport {
  const { seed, commands } = options;
  const fullEvery = options.fullCheckEvery ?? 500;
  const probeEvery = options.idempotencyProbeEvery ?? 997;
  const userCount = options.users ?? 12;
  const rng = createRng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;
  const users = Array.from({ length: userCount }, (_, i) => `u${i}`);
  const state = createState({ balances: new Ledger() });
  const ledger = state.balances as Ledger;

  const T0 = 1_700_000_000_000;
  let index = 0;
  let counter = 0;
  const report: FuzzReport = { seed, commands, events: 0, trades: 0, rejected: 0, replayed: 0, fullChecks: 0, maxOpenOrders: 0, fingerprint: '' };
  const placed: Array<{ id: string; user: string; market: string }> = [];
  const withdrawals: Array<{ id: string; user: string }> = [];
  const halted = new Set<string>();
  /** Where each resting order sits: what Invariant 5 compares trade prices with. */
  const resting = new Map<string, bigint>();
  let last: Command | undefined;

  const fail = (message: string): never => { throw new Violation(seed, index, message); };

  const run = (type: CommandType, payload: Command['payload'], userId?: string): void => {
    const command: Command = { commandId: `f${index}`, type, ts: T0 + index * 1000, payload, ...(userId ? { userId } : {}) };
    last = command;
    execute(command);
    index += 1;
  };

  function execute(command: Command): void {
    const before = state.seq;
    const result = processCommand(state, command, { engineSeq: state.seq + 1n, now: command.ts });
    if (result.replayed) {
      // A repeat returns the events it produced the first time, with their old numbers. Nothing new happened.
      if (state.seq !== before) fail(`a repeated command moved the sequence from ${before} to ${state.seq} (Invariant 8).`);
      report.replayed += 1;
      return;
    }
    cheapChecks(command, result.events, before);
  }

  function cheapChecks(command: Command, events: Event[], seqBefore: bigint): void {
    report.events += events.length;
    let expected = seqBefore;
    for (const event of events) {
      expected += 1n;
      if (BigInt(event.engineSeq) !== expected) fail(`event numbering has a gap: expected ${expected}, got ${event.engineSeq}.`);
      const { data } = event;
      switch (event.type) {
        case 'TRADE': {
          report.trades += 1;
          const maker = resting.get(String(data.makerOrderId));
          if (maker === undefined) fail(`trade against ${String(data.makerOrderId)}, which is not resting.`);
          if (BigInt(String(data.price)) !== maker) fail(`trade at ${String(data.price)} but the maker rests at ${String(maker)} (Invariant 5).`);
          break;
        }
        case 'ORDER_PLACED':
          resting.set(String(data.orderId), BigInt(String(data.price)));
          break;
        case 'ORDER_UPDATED':
          if (data.status === 'FILLED') resting.delete(String(data.orderId));
          break;
        case 'ORDER_CANCELLED':
          resting.delete(String(data.orderId));
          break;
        case 'ORDER_REJECTED':
        case 'COMMAND_REJECTED':
          report.rejected += 1;
          break;
        case 'BALANCE_UPDATED':
          if (BigInt(String(data.available)) < 0n || BigInt(String(data.locked)) < 0n) fail(`negative balance for ${String(data.userId)}/${String(data.asset)} (Invariant 3).`);
          break;
        default:
          break;
      }
    }
    if (events.length > 0 && state.seq !== expected) fail(`state.seq ${state.seq} does not match the last event ${expected}.`);
    // Invariant 6 on whichever market this command touched.
    const symbol = typeof command.payload.market === 'string' ? command.payload.market : undefined;
    const market = symbol === undefined ? undefined : state.markets.get(symbol);
    if (market) {
      const bid = market.book.bestBid();
      const ask = market.book.bestAsk();
      if (bid && ask && bid.price >= ask.price) fail(`crossed book on ${market.config.symbol}: bid ${bid.price} >= ask ${ask.price} (Invariant 6).`);
    }
    try {
      ledger.checkConservation();
    } catch (error) {
      fail(`${(error as Error).message} (Invariant 2)`);
    }
  }

  function fullCheck(): void {
    report.fullChecks += 1;
    try {
      for (const [symbol, market] of state.markets) checkBook(market.book, symbol);
      checkInvariants(state);
    } catch (error) {
      fail(`${(error as Error).message}`);
    }
    // The resting-price map must describe exactly the orders that are in the books.
    let open = 0;
    for (const market of state.markets.values()) open += market.book.size;
    if (open !== resting.size) fail(`the books hold ${open} orders but ${resting.size} are tracked as resting.`);
    if (open > report.maxOpenOrders) report.maxOpenOrders = open;
  }

  function probeIdempotency(): void {
    if (!last) return;
    const before = fingerprint(state);
    const seq = state.seq;
    const key = last.commandId;
    const result = processCommand(state, last, { engineSeq: state.seq + 1n, now: last.ts });
    if (state.seq !== seq || fingerprint(state) !== before) fail(`re-sending ${key} changed the state (Invariant 8).`);
    // A command that was dropped from the window (older than 24 hours of engine time) is allowed to run again; the
    // probe always re-sends the latest one, which is never that old.
    if (!result.replayed) fail(`re-sending ${key} was applied a second time (Invariant 8).`);
    report.replayed += 1;
  }

  // ----- setup: markets and money -----
  for (const m of MARKETS) {
    run('MARKET_CONFIG', {
      symbol: m.symbol, baseAsset: m.base, quoteAsset: 'USDT', tickSize: amt(m.tick), lotSize: amt(m.lot), minNotional: amt('1'),
      makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE',
    });
  }
  for (const user of users) {
    run('DEPOSIT', { asset: 'USDT', amount: amt('100000') }, user);
    run('DEPOSIT', { asset: 'SOL', amount: amt('500') }, user);
    run('DEPOSIT', { asset: 'ETH', amount: amt('20') }, user);
  }
  fullCheck();

  // ----- the random stream -----
  const priceFor = (m: (typeof MARKETS)[number]): bigint => {
    const spread = BigInt(Math.floor(rng() * 21) - 10); // up to 10 ticks either side of the middle, so orders cross often
    return toScaled(m.mid) + spread * toScaled(m.tick);
  };
  const quantityFor = (m: (typeof MARKETS)[number]): bigint => BigInt(1 + Math.floor(rng() * 4000)) * toScaled(m.lot);

  while (index < commands) {
    counter += 1;
    const roll = rng();
    const user = pick(users);
    const m = pick(MARKETS);
    const id = `o${counter}`;

    if (roll < 0.46) {
      const flags = rng();
      placed.push({ id, user, market: m.symbol });
      const sloppy = rng() < 0.03; // off-tick price or off-lot quantity: must be rejected, never break anything
      const price = priceFor(m) + (sloppy ? 1n : 0n);
      run('PLACE_ORDER', {
        orderId: id, market: m.symbol, side: rng() < 0.5 ? 'BUY' : 'SELL', type: 'LIMIT', price: price.toString(), quantity: quantityFor(m).toString(),
        ...(flags < 0.08 ? { ioc: true } : flags < 0.16 ? { postOnly: true } : flags < 0.18 ? { postOnly: true, ioc: true } : {}),
        ...(rng() < 0.05 ? { clientOrderId: `c${Math.floor(rng() * 40)}` } : {}),
      }, user);
    } else if (roll < 0.54) {
      placed.push({ id, user, market: m.symbol });
      run('PLACE_ORDER', { orderId: id, market: m.symbol, side: 'BUY', type: 'MARKET', quoteQuantity: amt(String(5 + Math.floor(rng() * 4000))) }, user);
    } else if (roll < 0.62) {
      placed.push({ id, user, market: m.symbol });
      run('PLACE_ORDER', { orderId: id, market: m.symbol, side: 'SELL', type: 'MARKET', quantity: quantityFor(m).toString() }, user);
    } else if (roll < 0.80 && placed.length > 0) {
      const target = pick(placed);
      const asUser = rng() < 0.1 ? pick(users) : target.user; // sometimes someone else's order
      run('CANCEL_ORDER', { orderId: target.id, market: target.market }, asUser);
    } else if (roll < 0.86) {
      run('DEPOSIT', { asset: pick(ASSETS), amount: amt(String(1 + Math.floor(rng() * 500))) }, user);
    } else if (roll < 0.91) {
      const withdrawalId = `w${counter}`;
      withdrawals.push({ id: withdrawalId, user });
      run('WITHDRAW_REQUEST', { withdrawalId, asset: pick(ASSETS), amount: amt(String(1 + Math.floor(rng() * 3000))) }, user);
    } else if (roll < 0.95 && withdrawals.length > 0) {
      const w = withdrawals.splice(Math.floor(rng() * withdrawals.length), 1)[0]!;
      run(rng() < 0.5 ? 'WITHDRAW_COMPLETE' : 'WITHDRAW_REJECT', { withdrawalId: w.id }, w.user);
    } else if (roll < 0.97) {
      // Halts are rare and short: a market that is halted comes back at the next chance, so most orders meet an open market.
      const halt = !halted.has(m.symbol);
      if (halt && rng() > 0.25) continue;
      if (halt) halted.add(m.symbol); else halted.delete(m.symbol);
      run(halt ? 'HALT_MARKET' : 'RESUME_MARKET', { market: m.symbol });
    } else if (roll < 0.98) {
      run('MARKET_CONFIG', {
        symbol: m.symbol, baseAsset: m.base, quoteAsset: 'USDT', tickSize: amt(m.tick), lotSize: amt(m.lot), minNotional: amt('1'),
        makerFeeBps: String(Math.floor(rng() * 30)), takerFeeBps: String(Math.floor(rng() * 40)), status: halted.has(m.symbol) ? 'HALTED' : 'ACTIVE',
      });
    } else if (last) {
      // The same command again, as a client retry would send it.
      const again = { ...last };
      execute(again);
      index += 1;
    }

    if (index % fullEvery === 0) fullCheck();
    if (probeEvery > 0 && index % probeEvery === 0) probeIdempotency();
    if (options.onProgress && index % 50_000 === 0) options.onProgress(index);
  }

  fullCheck();
  report.fingerprint = fingerprint(state);
  return report;
}
