import { describe, expect, it } from 'vitest';
import type { Command } from '@cex/types';
import { createRng } from '../test-utils/harness.js';
import { createState, processCommand } from './index.js';

const SCALE = 10n ** 8n;

const CONFIG: Command = {
  commandId: 'config', type: 'MARKET_CONFIG', ts: 0,
  payload: {
    symbol: 'SOL_USDT', baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: '1000000', lotSize: '100000',
    minNotional: '100000000', makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE',
  },
};

function runOnce(commands: Command[]): { rate: number; events: number } {
  const state = createState();
  processCommand(state, CONFIG, { engineSeq: 1n, now: 0 });
  let seq = state.seq + 1n;
  // Fund every user so orders are accepted and the real ledger does its work.
  for (let u = 0; u < 50; u += 1) {
    for (const asset of ['SOL', 'USDT']) {
      const funding: Command = {
        commandId: `fund-${u}-${asset}`, type: 'DEPOSIT', userId: `u${u}`, ts: 0,
        payload: { asset, amount: (10n ** 9n * SCALE).toString() },
      };
      seq += BigInt(processCommand(state, funding, { engineSeq: seq, now: 0 }).events.length);
    }
  }
  let events = 0;
  const start = performance.now();
  for (const command of commands) {
    const result = processCommand(state, command, { engineSeq: seq, now: 0 });
    seq += BigInt(result.events.length);
    events += result.events.length;
  }
  return { rate: commands.length / ((performance.now() - start) / 1000), events };
}

describe('engine benchmark', () => {
  it('processes at least 100,000 orders per second in-process', () => {
    const rng = createRng(1);
    const total = 100_000;
    const commands: Command[] = [];
    for (let i = 0; i < total; i += 1) {
      const buy = rng() < 0.5;
      // About half the orders cross the middle of a 200-tick range and trade.
      const tick = BigInt(Math.floor(rng() * 200));
      const price = (9_900n + tick) * 1_000_000n;
      commands.push({
        commandId: `c${i}`, type: 'PLACE_ORDER', userId: `u${i % 50}`, ts: 0,
        payload: {
          orderId: `o${i}`, market: 'SOL_USDT', side: buy ? 'BUY' : 'SELL', type: 'LIMIT',
          price: price.toString(), quantity: (BigInt(1 + Math.floor(rng() * 5)) * SCALE).toString(),
        },
      });
    }

    // Best of three fresh runs, so a busy machine does not fail the test.
    const runs = [runOnce(commands), runOnce(commands), runOnce(commands)];
    const rate = Math.max(...runs.map((run) => run.rate));
    const events = runs[0]!.events;
    console.log(`engine benchmark: ${Math.round(rate).toLocaleString()} orders/sec (${events.toLocaleString()} events per run)`);
    expect(events).toBeGreaterThan(total);
    expect(rate).toBeGreaterThanOrEqual(100_000);
  }, 60_000);
});
