import type { Redis } from 'ioredis';
import { GROUP, STREAM, type Command } from '@cex/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// The gateway's half of the stream contract, driven against the real runner.
import { EngineClient } from '../../../api-gateway/src/services/engine-client.js';
import { createState, Ledger, type EngineState } from '../engine/index.js';
import { amt } from '../test-utils/harness.js';
import { connect, redisAvailable } from '../test-utils/redis.js';
import { EngineRunner } from './engine-runner.js';

const available = await redisAvailable();

describe.skipIf(!available)('EngineClient to EngineRunner over Redis', () => {
  const connections: Redis[] = [];
  let state: EngineState;
  let runner: EngineRunner;
  let client: EngineClient;

  beforeEach(async () => {
    connections.push(connect(14), connect(14), connect(14));
    const [engineRedis, gatewayRedis, replyRedis] = connections as [Redis, Redis, Redis];
    await engineRedis.flushdb();
    state = createState({ balances: new Ledger() });
    runner = new EngineRunner(engineRedis, state, { blockMs: 100 });
    client = new EngineClient(gatewayRedis, replyRedis, { maxQueueLen: 100_000, blockMs: 100 });
    await runner.start();
    await client.start();
  });

  afterEach(async () => {
    await client.stop();
    await runner.stop();
    for (const connection of connections.splice(0)) connection.disconnect();
  });

  it('round-trips a command and its reply', async () => {
    const result = await client.send({ commandId: 'e2e-1', type: 'DEPOSIT', userId: 'alice', ts: Date.now(), payload: { asset: 'USDT', amount: amt('3') } });
    expect(result).toMatchObject({ status: 'REPLIED', reply: { commandId: 'e2e-1', status: 'OK', balance: { available: amt('3') } } });
  });

  it('handles at least 3,000 commands per second end to end', async () => {
    const total = 15_000;
    const concurrency = 500;
    const commands: Command[] = Array.from({ length: total }, (_, index) => ({
      commandId: `load-${index}`, type: 'DEPOSIT', userId: `u${index % 100}`, ts: 0, payload: { asset: 'USDT', amount: amt('1') },
    }));
    let next = 0;
    let replied = 0;
    const startedAt = performance.now();
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < total) {
        const result = await client.send(commands[next++] as Command);
        if (result.status === 'REPLIED') replied += 1;
      }
    }));
    const seconds = (performance.now() - startedAt) / 1000;
    const rate = total / seconds;
    console.log(`end-to-end: ${Math.round(rate).toLocaleString('en-US')} commands/sec (${total} commands, ${concurrency} in flight)`);

    expect(replied).toBe(total);
    expect(rate).toBeGreaterThanOrEqual(3000);
    expect((state.balances as Ledger).get('u0', 'USDT').available).toBe(BigInt(amt('150')));
    const [pending] = (await connections[0]!.xpending(STREAM.COMMANDS, GROUP.ENGINE)) as [number];
    expect(pending).toBe(0);
  }, 60_000);
});
