import type { Redis } from 'ioredis';
import { GROUP, STREAM, STREAM_FIELD, type Command, type EngineReply, type Event } from '@cex/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createState, Ledger, type EngineState } from '../engine/index.js';
import { amt, SYMBOL } from '../test-utils/harness.js';
import { connect, readStream, redisAvailable, waitFor } from '../test-utils/redis.js';
import { EngineRunner, type RunnerOptions } from './engine-runner.js';

const available = await redisAvailable();
if (!available) console.warn('Redis is not reachable: skipping engine runner integration tests. Start it with docker compose.');

let counter = 0;
const command = (type: Command['type'], payload: Command['payload'], userId?: string, commandId?: string): Command => {
  counter += 1;
  return { commandId: commandId ?? `cmd-${counter}`, type, ts: 0, payload, ...(userId ? { userId } : {}) };
};
const deposit = (userId: string, amount: string, commandId?: string) => command('DEPOSIT', { asset: 'USDT', amount: amt(amount) }, userId, commandId);
const marketConfig = () => command('MARKET_CONFIG', {
  symbol: SYMBOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'),
  minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE',
});

async function enqueue(redis: Redis, commands: Command[]): Promise<void> {
  const pipeline = redis.pipeline();
  for (const entry of commands) pipeline.xadd(STREAM.COMMANDS, '*', STREAM_FIELD, JSON.stringify(entry));
  await pipeline.exec();
}

const pendingCount = async (redis: Redis): Promise<number> => {
  const summary = (await redis.xpending(STREAM.COMMANDS, GROUP.ENGINE)) as [number, ...unknown[]];
  return summary[0];
};

/** A runner whose first commit "crashes": the batch was processed in memory but nothing reached Redis. */
class CrashingRunner extends EngineRunner {
  // The queued MULTI is never sent; ioredis buffers it locally until exec().
  protected override async commit(): Promise<void> {
    throw new Error('simulated crash before commit');
  }
}

describe.skipIf(!available)('EngineRunner with Redis', () => {
  let redis: Redis;
  let state: EngineState;
  const runners: EngineRunner[] = [];
  const runner = (options: RunnerOptions = {}, Kind = EngineRunner): EngineRunner => {
    const created = new Kind(redis, state, { blockMs: 50, ...options });
    runners.push(created);
    return created;
  };

  beforeEach(async () => {
    redis = connect(15);
    await redis.flushdb();
    state = createState({ balances: new Ledger() });
  });

  afterEach(async () => {
    for (const created of runners.splice(0)) await created.stop();
    redis.disconnect();
  });

  it('processes 10,000 commands in order, with strictly increasing engineSeq', async () => {
    const commands = Array.from({ length: 10_000 }, (_, index) => deposit(`u${index % 50}`, '1'));
    await enqueue(redis, commands);
    await runner().start();
    await waitFor(async () => (await redis.xlen(STREAM.REPLIES)) >= commands.length);

    const replies = await readStream<EngineReply>(redis, STREAM.REPLIES);
    expect(replies.map((reply) => reply.commandId)).toEqual(commands.map((entry) => entry.commandId));
    expect(replies.every((reply) => reply.status === 'OK')).toBe(true);

    const events = await readStream<Event>(redis, STREAM.EVENTS);
    expect(events).toHaveLength(commands.length);
    events.forEach((event, index) => expect(event.engineSeq).toBe(String(index + 1)));
    expect((state.balances as Ledger).get('u0', 'USDT').available).toBe(BigInt(amt('200')));
    expect(await pendingCount(redis)).toBe(0);
  }, 60_000);

  it('answers a duplicate commandId with the original reply and publishes its events once', async () => {
    await runner().start();
    await enqueue(redis, [deposit('alice', '10', 'same'), deposit('alice', '10', 'same')]);
    await waitFor(async () => (await redis.xlen(STREAM.REPLIES)) === 2);

    const [first, second] = await readStream<EngineReply>(redis, STREAM.REPLIES);
    expect(second).toEqual(first);
    expect(first).toMatchObject({ status: 'OK', balance: { asset: 'USDT', available: amt('10') } });
    expect(await redis.xlen(STREAM.EVENTS)).toBe(1);
    expect((state.balances as Ledger).get('alice', 'USDT').available).toBe(BigInt(amt('10')));
  });

  it('answers a duplicate clientOrderId with the original order', async () => {
    await enqueue(redis, [marketConfig(), deposit('bob', '1000')]);
    const place = (commandId: string) => command('PLACE_ORDER', {
      orderId: `order-${commandId}`, market: SYMBOL, side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1'), clientOrderId: 'mine',
    }, 'bob', commandId);
    await enqueue(redis, [place('p1'), place('p2')]);
    await runner().start();
    await waitFor(async () => (await redis.xlen(STREAM.REPLIES)) === 4);
    const replies = await readStream<EngineReply>(redis, STREAM.REPLIES);
    expect(replies[3]!.order).toEqual(replies[2]!.order);
    expect(replies[3]!.order?.orderId).toBe('order-p1');
  });

  it('recovers entries that were read but never acknowledged', async () => {
    const first = runner();
    await first.init();
    await enqueue(redis, [deposit('alice', '5'), deposit('alice', '7')]);
    // The engine read the batch and died before doing anything with it.
    await redis.xreadgroup('GROUP', GROUP.ENGINE, first.consumer, 'COUNT', 10, 'STREAMS', STREAM.COMMANDS, '>');
    expect(await pendingCount(redis)).toBe(2);

    await runner().start();
    expect(await pendingCount(redis)).toBe(0);
    expect(await redis.xlen(STREAM.REPLIES)).toBe(2);
    expect((state.balances as Ledger).get('alice', 'USDT').available).toBe(BigInt(amt('12')));
  });

  it('applies a command exactly once when the engine dies after processing but before the ack', async () => {
    const crashing = runner({}, CrashingRunner);
    await crashing.init();
    await enqueue(redis, [deposit('alice', '5', 'd1')]);
    await expect(crashing.pollOnce(50)).rejects.toThrow('simulated crash');
    // In memory the deposit happened; in Redis nothing was published and the entry is still pending.
    expect((state.balances as Ledger).get('alice', 'USDT').available).toBe(BigInt(amt('5')));
    expect(await redis.xlen(STREAM.REPLIES)).toBe(0);
    expect(await pendingCount(redis)).toBe(1);

    // Restart with the same state (Phase 10 restores it from the journal).
    await runner().start();
    expect(await pendingCount(redis)).toBe(0);
    expect((state.balances as Ledger).get('alice', 'USDT').available).toBe(BigInt(amt('5')));
    expect(await readStream<EngineReply>(redis, STREAM.REPLIES)).toMatchObject([{ commandId: 'd1', status: 'OK' }]);
    expect(await readStream<Event>(redis, STREAM.EVENTS)).toMatchObject([{ commandId: 'd1', type: 'BALANCE_UPDATED' }]);
  });

  it('acknowledges and skips malformed entries without stopping', async () => {
    await redis.xadd(STREAM.COMMANDS, '*', STREAM_FIELD, '{not json');
    await redis.xadd(STREAM.COMMANDS, '*', 'other', 'field');
    await enqueue(redis, [deposit('alice', '1')]);
    await runner().start();
    await waitFor(async () => (await redis.xlen(STREAM.REPLIES)) === 1);
    await waitFor(async () => (await pendingCount(redis)) === 0);
  });

  it('leaves no unacknowledged entries after a clean shutdown', async () => {
    const running = runner({ batchSize: 10 });
    await running.start();
    await enqueue(redis, Array.from({ length: 500 }, () => deposit('alice', '1')));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await running.stop();
    expect(await pendingCount(redis)).toBe(0);
    const replied = await redis.xlen(STREAM.REPLIES);
    expect(replied).toBeGreaterThan(0);
    // Whatever was not read yet is still in the stream for the next start.
    await runner().start();
    await waitFor(async () => (await redis.xlen(STREAM.REPLIES)) === 500);
  });

  it('trims acknowledged commands and events older than the retention window', async () => {
    let clock = Date.now();
    const trimming = runner({ trimIntervalMs: 0, now: () => clock, batchSize: 1000 });
    await trimming.init();
    await enqueue(redis, Array.from({ length: 2000 }, () => deposit('alice', '1')));
    while ((await trimming.pollOnce(10)) > 0);
    // MINID ~ drops whole internal nodes (100 entries each), so a node's worth can remain.
    expect(await redis.xlen(STREAM.COMMANDS)).toBeLessThan(200);
    expect(await redis.xlen(STREAM.EVENTS)).toBe(2000);

    clock += 8 * 24 * 60 * 60 * 1000;
    await trimming.pollOnce(10);
    expect(await redis.xlen(STREAM.EVENTS)).toBeLessThan(200);
  }, 30_000);
});
