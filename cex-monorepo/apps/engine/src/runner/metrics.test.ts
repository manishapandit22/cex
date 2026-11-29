import { describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { Registry } from '@cex/metrics';
import { STREAM, STREAM_FIELD, type Command } from '@cex/types';
import { createState, Ledger } from '../engine/index.js';
import { amt, SYMBOL } from '../test-utils/harness.js';
import { EngineRunner } from './engine-runner.js';

/** The Redis commands the runner uses, over arrays. */
class FakeRedis {
  queue: Array<[string, string[]]> = [];
  length = 0;
  failXlen = false;
  published: string[] = [];
  acked: string[] = [];
  async xgroup(): Promise<void> {}
  async xreadgroup(...args: Array<string | number>): Promise<unknown> {
    if (args.at(-1) === '0') return null;
    const batch = this.queue.splice(0, 100);
    return batch.length > 0 ? [[STREAM.COMMANDS, batch]] : null;
  }
  multi() {
    const chain = {
      xadd: (stream: string) => { this.published.push(stream); return chain; },
      xack: (_s: string, _g: string, id: string) => { this.acked.push(id); return chain; },
      exec: async () => [],
    };
    return chain;
  }
  pipeline() { const chain = { xtrim: () => chain, exec: async () => [] }; return chain; }
  async xlen(): Promise<number> { if (this.failXlen) throw new Error('down'); return this.length; }
}

const redisOf = (fake: FakeRedis): Redis => fake as unknown as Redis;
let n = 0;
const entry = (command: Command): [string, string[]] => [`${++n}-0`, [STREAM_FIELD, JSON.stringify(command)]];
const cmd = (type: Command['type'], payload: Command['payload'], userId?: string, commandId = `c${++n}`): Command => ({ commandId, type, ts: 1_700_000_000_000, payload, ...(userId ? { userId } : {}) });

const config = cmd('MARKET_CONFIG', { symbol: SYMBOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE' });
const deposit = (user: string) => cmd('DEPOSIT', { asset: 'USDT', amount: amt('1000') }, user);
const buy = (user: string, id: string) => cmd('PLACE_ORDER', { orderId: id, market: SYMBOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1') }, user);

const metric = (registry: Registry, line: string): string | undefined => new RegExp(`^${line.replace(/[{}"]/g, '\\$&')} (\\S+)$`, 'm').exec(registry.render())?.[1];

function setup(options: { invariantCheckEveryMs?: number; now?: () => number } = {}) {
  const fake = new FakeRedis();
  const registry = new Registry();
  const state = createState({ balances: new Ledger() });
  const errors: string[] = [];
  const logger = { info: () => undefined, warn: () => undefined, error: (_o: Record<string, unknown>, message: string) => { errors.push(message); } };
  const runner = new EngineRunner(redisOf(fake), state, { registry, blockMs: 1, logger, ...options });
  return { fake, registry, state, runner, errors };
}

describe('engine metrics', () => {
  it('counts commands by outcome and times each one', async () => {
    const { fake, registry, runner } = setup({ invariantCheckEveryMs: 0 });
    fake.queue.push(entry(config), entry(deposit('u1')), entry(buy('u1', 'o1')));
    const repeated = cmd('DEPOSIT', { asset: 'USDT', amount: amt('5') }, 'u1', 'same-id');
    fake.queue.push(entry(repeated), entry(repeated)); // the second is a repeat
    fake.queue.push(entry(buy('poor', 'o2'))); // no funds: rejected
    fake.queue.push(['bad-1', [STREAM_FIELD, 'not json']]);
    await runner.pollOnce(1);

    expect(metric(registry, 'engine_commands_total{result="applied"}')).toBe('4'); // config, deposit, buy, first of the pair
    expect(metric(registry, 'engine_commands_total{result="replayed"}')).toBe('1');
    expect(metric(registry, 'engine_commands_total{result="rejected"}')).toBe('1');
    expect(metric(registry, 'engine_commands_total{result="malformed"}')).toBe('1');
    // Five commands were timed; the malformed one never reached the engine.
    expect(metric(registry, 'engine_command_latency_seconds_count')).toBe('6');
    expect(registry.render()).toMatch(/engine_command_latency_seconds_bucket\{le="\+Inf"\} 6/);
    expect(Number(metric(registry, 'engine_command_latency_seconds_sum'))).toBeGreaterThan(0);
  });

  it('reports sequence, open orders and markets as of the moment of the scrape', async () => {
    const { fake, registry, runner, state } = setup({ invariantCheckEveryMs: 0 });
    expect(metric(registry, 'engine_seq')).toBe('0');
    fake.queue.push(entry(config), entry(deposit('u1')), entry(buy('u1', 'o1')), entry(buy('u1', 'o2')));
    await runner.pollOnce(1);
    expect(metric(registry, 'engine_open_orders')).toBe('2');
    expect(metric(registry, 'engine_markets')).toBe('1');
    expect(Number(metric(registry, 'engine_seq'))).toBe(Number(state.seq));
    expect(Number(metric(registry, 'engine_seq'))).toBeGreaterThan(4);
    expect(Number(metric(registry, 'engine_idempotency_entries'))).toBeGreaterThan(3);
  });

  it('reports the queue length it read from engine.commands, and survives a failed read', async () => {
    const { fake, registry, runner } = setup({ invariantCheckEveryMs: 0 });
    fake.length = 1234;
    await runner.pollOnce(1);
    expect(metric(registry, 'engine_queue_depth')).toBe('1234');
    fake.failXlen = true;
    fake.length = 9;
    await new Promise((resolve) => setTimeout(resolve, 1100)); // the read is throttled to once a second
    await expect(runner.pollOnce(1)).resolves.toBe(0);
    expect(metric(registry, 'engine_queue_depth')).toBe('1234'); // the last good value stays
  });

  it('exports zero invariant failures from the start, so an alert on the counter has a series', () => {
    const { registry } = setup();
    expect(metric(registry, 'engine_invariant_failures_total')).toBe('0');
    expect(metric(registry, 'engine_invariant_checks_total')).toBe('0');
  });

  it('works without a registry: nothing is measured and nothing breaks', async () => {
    const fake = new FakeRedis();
    const runner = new EngineRunner(redisOf(fake), createState({ balances: new Ledger() }), { blockMs: 1, invariantCheckEveryMs: 0 });
    fake.queue.push(entry(config), entry(deposit('u1')));
    await expect(runner.pollOnce(1)).resolves.toBe(2);
  });
});

describe('the runtime invariant sweep', () => {
  it('runs on its interval while the engine is healthy, and records when it last finished', async () => {
    let clock = 1_000_000;
    const { fake, registry, runner } = setup({ invariantCheckEveryMs: 5_000, now: () => clock });
    fake.queue.push(entry(config), entry(deposit('u1')), entry(buy('u1', 'o1')));
    await runner.pollOnce(1);
    expect(metric(registry, 'engine_invariant_checks_total')).toBe('0'); // not due yet
    clock += 5_000;
    await runner.pollOnce(1);
    expect(metric(registry, 'engine_invariant_checks_total')).toBe('1');
    expect(metric(registry, 'engine_invariant_failures_total')).toBe('0');
    expect(Number(metric(registry, 'engine_last_invariant_check_timestamp_seconds'))).toBe(clock / 1000);
    clock += 1_000;
    await runner.pollOnce(1);
    expect(metric(registry, 'engine_invariant_checks_total')).toBe('1'); // and not again until the interval has passed
  });

  it('counts the failure, says so, and stops the engine when state breaks an invariant', async () => {
    let clock = 1_000_000;
    const { fake, registry, runner, state, errors } = setup({ invariantCheckEveryMs: 1_000, now: () => clock });
    fake.queue.push(entry(config), entry(deposit('u1')));
    await runner.pollOnce(1);
    // Money appears from nowhere: a credit with no deposit behind it breaks conservation.
    (state.balances as Ledger).credit('u1', 'USDT', 7n, 'DEPOSIT', 'corruption');
    clock += 1_000;
    await expect(runner.pollOnce(1)).rejects.toThrow(/Conservation broken for USDT/);
    expect(metric(registry, 'engine_invariant_failures_total')).toBe('1');
    expect(metric(registry, 'engine_invariant_checks_total')).toBe('1');
    expect(errors).toContain('Invariant check failed; stopping the engine');
  });

  it('also catches a corrupted order book', async () => {
    let clock = 1_000_000;
    const { fake, registry, runner, state } = setup({ invariantCheckEveryMs: 1_000, now: () => clock });
    fake.queue.push(entry(config), entry(deposit('u1')), entry(buy('u1', 'o1')));
    await runner.pollOnce(1);
    const level = state.markets.get(SYMBOL)!.book.bids.best()!;
    level.totalQuantity += 1n; // the level no longer matches its orders (Invariant 11)
    clock += 1_000;
    await expect(runner.pollOnce(1)).rejects.toThrow(/total/);
    expect(metric(registry, 'engine_invariant_failures_total')).toBe('1');
  });

  it('can be switched off, and can be run on demand', async () => {
    let clock = 1_000_000;
    const { fake, registry, runner, state } = setup({ invariantCheckEveryMs: 0, now: () => clock });
    fake.queue.push(entry(config), entry(deposit('u1')));
    await runner.pollOnce(1);
    clock += 10 * 60_000;
    await runner.pollOnce(1);
    expect(metric(registry, 'engine_invariant_checks_total')).toBe('0'); // off
    runner.checkInvariantsIfDue(true);
    expect(metric(registry, 'engine_invariant_checks_total')).toBe('1');
    (state.balances as Ledger).credit('u1', 'USDT', 1n, 'DEPOSIT', 'x');
    expect(() => runner.checkInvariantsIfDue(true)).toThrow();
  });
});
