import { Redis } from 'ioredis';
import { STREAM, STREAM_FIELD, type Command, type EngineReply } from '@cex/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../errors/app-error.js';
import { EngineClient, httpStatusFor, type EngineClientOptions } from './engine-client.js';

// Database 13 of the dev Redis; the engine's integration tests use 14 and 15.
const URL = `${(process.env.REDIS_TEST_URL ?? 'redis://:cex_dev_redis@localhost:6379').replace(/\/\d+$/, '')}/13`;

async function redisAvailable(): Promise<boolean> {
  const probe = new Redis(URL, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null, connectTimeout: 1000 });
  try {
    await probe.connect();
    await probe.ping();
    return true;
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
}

const available = await redisAvailable();
if (!available) console.warn('Redis is not reachable: skipping EngineClient tests. Start it with docker compose.');

let counter = 0;
const command = (commandId = `c-${++counter}`): Command => ({ commandId, type: 'DEPOSIT', userId: 'u1', ts: 0, payload: { asset: 'USDT', amount: '1' } });

/** Stand-in for the engine: answers every command on engine.commands with an OK reply. */
function fakeEngine(redis: Redis, answer: (command: Command) => EngineReply | null): () => Promise<void> {
  let running = true;
  const loop = (async () => {
    let lastId = '0-0';
    while (running) {
      const result = (await redis.xread('BLOCK', 50, 'STREAMS', STREAM.COMMANDS, lastId)) as [string, [string, string[]][]][] | null;
      for (const [id, fields] of result?.[0]?.[1] ?? []) {
        lastId = id;
        const reply = answer(JSON.parse(fields[1] as string) as Command);
        if (reply) await redis.xadd(STREAM.REPLIES, '*', STREAM_FIELD, JSON.stringify(reply));
      }
    }
  })();
  return async () => { running = false; await loop; };
}

describe.skipIf(!available)('EngineClient', () => {
  let redis: Redis;
  let replies: Redis;
  let engine: Redis;
  let client: EngineClient | undefined;
  let stopEngine: (() => Promise<void>) | undefined;

  const start = async (options: Partial<EngineClientOptions> = {}): Promise<EngineClient> => {
    client = new EngineClient(redis, replies, { maxQueueLen: 1000, blockMs: 50, ...options });
    await client.start();
    return client;
  };

  beforeEach(async () => {
    redis = new Redis(URL);
    replies = new Redis(URL);
    engine = new Redis(URL);
    await redis.flushdb();
  });

  afterEach(async () => {
    await stopEngine?.();
    stopEngine = undefined;
    await client?.stop();
    client = undefined;
    for (const connection of [redis, replies, engine]) connection.disconnect();
  });

  it('resolves send() with the reply that matches its commandId', async () => {
    stopEngine = fakeEngine(engine, (sent) => ({ commandId: sent.commandId, engineSeq: '1', status: 'OK' }));
    const engineClient = await start();
    const sent = [command(), command(), command()];
    const results = await Promise.all(sent.map((entry) => engineClient.send(entry)));
    expect(results.map((result) => result.status === 'REPLIED' && result.reply.commandId)).toEqual(sent.map((entry) => entry.commandId));
    expect(engineClient.waiting).toBe(0);
    expect(httpStatusFor(results[0]!)).toBe(201);
  });

  it('writes the command to engine.commands as JSON', async () => {
    const engineClient = await start({ timeoutMs: 10 });
    const sent = command();
    await engineClient.send(sent);
    const [[, fields]] = (await redis.xrange(STREAM.COMMANDS, '-', '+')) as [string, string[]][] as [[string, string[]]];
    expect(fields).toEqual([STREAM_FIELD, JSON.stringify(sent)]);
  });

  it('answers PENDING (HTTP 202) when the engine does not reply in time, and forgets the waiter', async () => {
    const engineClient = await start({ timeoutMs: 100 });
    const startedAt = Date.now();
    const result = await engineClient.send(command('slow'));
    expect(result).toEqual({ status: 'PENDING', commandId: 'slow' });
    expect(httpStatusFor(result)).toBe(202);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(90);
    expect(engineClient.waiting).toBe(0);
  });

  it('maps an engine rejection to 422', async () => {
    stopEngine = fakeEngine(engine, (sent) => ({ commandId: sent.commandId, engineSeq: '1', status: 'REJECTED', code: 'INSUFFICIENT_FUNDS' }));
    const result = await (await start()).send(command());
    expect(result).toMatchObject({ status: 'REPLIED', reply: { status: 'REJECTED', code: 'INSUFFICIENT_FUNDS' } });
    expect(httpStatusFor(result)).toBe(422);
  });

  it('refuses with 503 ENGINE_BUSY when engine.commands is longer than MAX_QUEUE_LEN', async () => {
    const engineClient = await start({ maxQueueLen: 3, timeoutMs: 10, queueCheckMs: 0 });
    for (let index = 0; index < 4; index += 1) await redis.xadd(STREAM.COMMANDS, '*', STREAM_FIELD, '{}');
    const error = await engineClient.send(command()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'ENGINE_BUSY', statusCode: 503 });
    expect(await redis.xlen(STREAM.COMMANDS)).toBe(4);
  });

  it('ignores replies written before it started and replies nobody waits for', async () => {
    await redis.xadd(STREAM.REPLIES, '*', STREAM_FIELD, JSON.stringify({ commandId: 'old', engineSeq: '1', status: 'REJECTED' }));
    const engineClient = await start({ timeoutMs: 150 });
    stopEngine = fakeEngine(engine, (sent) => (sent.commandId === 'old' ? null : { commandId: 'stray', engineSeq: '2', status: 'OK' }));
    expect(await engineClient.send(command('old'))).toEqual({ status: 'PENDING', commandId: 'old' });
  });
});
