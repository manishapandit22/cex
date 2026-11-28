import type { Command, Event } from '@cex/types';
// Test-only: real engine output is the only trustworthy source of events for the projection.
import { createState, Ledger, processCommand } from '../../../engine/src/engine/index.js';
import { amt, createRng, SYMBOL } from '../../../engine/src/test-utils/harness.js';

const USERS = ['u0', 'u1', 'u2', 'u3', 'u4'];
const T0 = 1_700_000_000_000;

/** Runs a seeded workload through the real engine and returns every event plus the final engine state. */
export function simulate(seed: number, count: number): { events: Event[]; ledger: Ledger } {
  const rng = createRng(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(rng() * items.length)]!;
  const state = createState();
  const events: Event[] = [];
  const placed: Array<{ id: string; user: string }> = [];
  let index = 0;
  const run = (type: Command['type'], payload: Command['payload'], userId?: string): void => {
    const command: Command = { commandId: `c${index}`, type, ts: T0 + index, payload, ...(userId ? { userId } : {}) };
    events.push(...processCommand(state, command, { engineSeq: state.seq + 1n, now: T0 + index }).events);
    index += 1;
  };
  run('MARKET_CONFIG', {
    symbol: SYMBOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'),
    minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE',
  });
  for (const user of USERS) {
    run('DEPOSIT', { asset: 'USDT', amount: amt('1000000'), depositId: `d-${user}-usdt` }, user);
    run('DEPOSIT', { asset: 'SOL', amount: amt('10000'), depositId: `d-${user}-sol` }, user);
  }
  while (index < count) {
    const roll = rng();
    const user = pick(USERS);
    const id = `o${index}`;
    const price = amt((99 + Math.floor(rng() * 21) / 10).toFixed(2));
    const quantity = amt((1 + Math.floor(rng() * 4)).toString());
    if (roll < 0.6) {
      placed.push({ id, user });
      run('PLACE_ORDER', { orderId: id, market: SYMBOL, side: rng() < 0.5 ? 'BUY' : 'SELL', type: 'LIMIT', price, quantity }, user);
    } else if (roll < 0.7) {
      placed.push({ id, user });
      run('PLACE_ORDER', { orderId: id, market: SYMBOL, side: 'BUY', type: 'MARKET', quoteQuantity: amt('200') }, user);
    } else if (roll < 0.93 && placed.length > 0) {
      const target = pick(placed);
      run('CANCEL_ORDER', { orderId: target.id, market: SYMBOL }, target.user);
    } else {
      run('WITHDRAW_REQUEST', { withdrawalId: `w${index}`, userId: user, asset: 'USDT', amount: amt('5') }, user);
    }
  }
  return { events, ledger: state.balances as Ledger };
}
