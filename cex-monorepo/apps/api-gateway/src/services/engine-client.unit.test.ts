import { describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { STREAM, STREAM_FIELD, type Command, type EngineReply } from '@cex/types';
import { AppError } from '../errors/app-error.js';
import { EngineClient, httpStatusFor } from './engine-client.js';

/** Just the stream commands EngineClient uses, over arrays: no Redis needed. */
class FakeRedis {
  commands: Array<[string, string[]]> = [];
  replies: Array<[string, string[]]> = [];
  xlenValue = 0;
  xlenCalls = 0;
  xaddCalls = 0;
  xreadCalls = 0;
  failXread = 0;
  private sequence = 0;

  async xlen(): Promise<number> { this.xlenCalls += 1; return this.xlenValue; }
  async xadd(stream: string, _id: string, field: string, value: string): Promise<string> {
    this.xaddCalls += 1;
    const id = `${++this.sequence}-0`;
    if (stream === STREAM.COMMANDS) this.commands.push([id, [field, value]]);
    return id;
  }
  async xrevrange(): Promise<Array<[string, string[]]>> {
    const last = this.replies.at(-1);
    return last ? [last] : [];
  }
  async xread(...args: Array<string | number>): Promise<unknown> {
    this.xreadCalls += 1;
    if (this.failXread > 0) { this.failXread -= 1; throw new Error('connection lost'); }
    const lastId = String(args.at(-1));
    const after = (id: string): boolean => Number(id.split('-')[0]) > Number(lastId.split('-')[0]);
    const found = this.replies.filter(([id]) => after(id));
    if (found.length === 0) { await new Promise((resolve) => setTimeout(resolve, 3)); return null; }
    return [[STREAM.REPLIES, found]];
  }

  /** The engine answering: a reply entry appears on engine.replies. */
  reply(reply: EngineReply | string): void {
    this.replies.push([`${++this.sequence}-0`, [STREAM_FIELD, typeof reply === 'string' ? reply : JSON.stringify(reply)]]);
  }
}

const asRedis = (fake: FakeRedis): Redis => fake as unknown as Redis;
const command = (id: string, type: Command['type'] = 'PLACE_ORDER'): Command => ({ commandId: id, type, userId: 'u', ts: 1, payload: {} });
const ok = (commandId: string): EngineReply => ({ commandId, engineSeq: '1', status: 'OK' });
const flush = (ms = 15): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function started(options: { timeoutMs?: number; maxQueueLen?: number; queueCheckMs?: number } = {}) {
  const queue = new FakeRedis();
  const replyConnection = new FakeRedis();
  // The reply reader and the sender are different connections in real life; here they share one list of replies.
  replyConnection.replies = queue.replies;
  const client = new EngineClient(asRedis(queue), asRedis(replyConnection), { maxQueueLen: 100, blockMs: 3, timeoutMs: 80, ...options });
  await client.start();
  return { client, queue, replyConnection };
}

describe('EngineClient.send', () => {
  it('refuses to be used before start()', async () => {
    const client = new EngineClient(asRedis(new FakeRedis()), asRedis(new FakeRedis()), { maxQueueLen: 10 });
    await expect(client.send(command('c1'))).rejects.toThrow(/before start/);
  });

  it('appends the command to engine.commands and resolves with the reply that carries its commandId', async () => {
    const { client, queue } = await started();
    const pending = client.send(command('c1'));
    await flush(5);
    expect(queue.commands).toHaveLength(1);
    expect(JSON.parse(queue.commands[0]![1][1]!)).toMatchObject({ commandId: 'c1', type: 'PLACE_ORDER' });
    queue.reply(ok('someone-else')); // another request's answer is not ours
    queue.reply(ok('c1'));
    expect(await pending).toEqual({ status: 'REPLIED', reply: ok('c1') });
    expect(client.waiting).toBe(0);
    await client.stop();
  });

  it('answers PENDING when the engine does not reply in time, and forgets the waiter', async () => {
    const { client } = await started({ timeoutMs: 20 });
    const result = await client.send(command('slow'));
    expect(result).toEqual({ status: 'PENDING', commandId: 'slow' });
    expect(client.waiting).toBe(0);
    await client.stop();
  });

  it('gives every waiter on the same commandId the reply (two requests, one command)', async () => {
    const { client, queue } = await started();
    const a = client.send(command('shared'));
    const b = client.send(command('shared'));
    await flush(5);
    queue.reply(ok('shared'));
    expect((await a).status).toBe('REPLIED');
    expect((await b).status).toBe('REPLIED');
    await client.stop();
  });

  it('only sees replies written after it started, not old ones', async () => {
    const queue = new FakeRedis();
    queue.reply(ok('old')); // from before this gateway came up
    const replyConnection = new FakeRedis();
    replyConnection.replies = queue.replies;
    const client = new EngineClient(asRedis(queue), asRedis(replyConnection), { maxQueueLen: 10, blockMs: 3, timeoutMs: 25 });
    await client.start();
    expect((await client.send(command('old'))).status).toBe('PENDING'); // the old reply with that id is ignored
    await client.stop();
  });

  it('ignores reply entries it cannot read, and keeps working', async () => {
    const { client, queue } = await started();
    const pending = client.send(command('c2'));
    await flush(5);
    queue.reply('not json');
    queue.reply('{"engineSeq":"1"}'); // no commandId
    queue.replies.push(['99-0', ['other-field', 'x']]);
    queue.reply(ok('c2'));
    expect((await pending).status).toBe('REPLIED');
    await client.stop();
  });

  it('carries on after the reply connection drops for a moment', async () => {
    const { client, queue, replyConnection } = await started({ timeoutMs: 1500 }); // the reader waits 100 ms after an error
    replyConnection.failXread = 2;
    const pending = client.send(command('c3'));
    await flush(5);
    queue.reply(ok('c3'));
    expect((await pending).status).toBe('REPLIED');
    await client.stop();
  });
});

describe('backpressure', () => {
  it('refuses with 503 ENGINE_BUSY when the queue is longer than the limit, without queueing the command', async () => {
    const { client, queue } = await started({ maxQueueLen: 5, queueCheckMs: 0 }); // measure on every send
    queue.xlenValue = 6;
    const error = await client.send(command('busy')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'ENGINE_BUSY', statusCode: 503, details: { queued: 6 } });
    expect(queue.xaddCalls).toBe(0);
    queue.xlenValue = 5; // exactly at the limit is still allowed
    const pending = client.send(command('fine'));
    await flush(5);
    queue.reply(ok('fine'));
    expect((await pending).status).toBe('REPLIED');
    await client.stop();
  });

  it('measures the queue once for sends that arrive together, and again after the interval', async () => {
    const { client, queue } = await started({ queueCheckMs: 10_000 });
    await Promise.all([client.send(command('a')), client.send(command('b')), client.send(command('c'))]);
    expect(queue.xlenCalls).toBe(1);

    const fresh = await started({ queueCheckMs: 0 });
    await Promise.all([fresh.client.send(command('a')), fresh.client.send(command('b'))]);
    expect(fresh.queue.xlenCalls).toBe(2);
    await client.stop();
    await fresh.client.stop();
  });

  it('retries the measurement after a failed one', async () => {
    const { client, queue } = await started({ queueCheckMs: 10_000 });
    let calls = 0;
    queue.xlen = async () => { calls += 1; if (calls === 1) throw new Error('redis down'); return 0; };
    await expect(client.send(command('x'))).rejects.toThrow('redis down');
    expect((await client.send(command('y'))).status).toBe('PENDING');
    expect(calls).toBe(2);
    await client.stop();
  });
});

describe('lifecycle', () => {
  it('start() is idempotent and stop() ends the reader', async () => {
    const { client, replyConnection } = await started();
    await client.start();
    await client.stop();
    const reads = replyConnection.xreadCalls;
    await flush(15);
    expect(replyConnection.xreadCalls).toBe(reads);
  });
});

describe('httpStatusFor', () => {
  it('maps results to the status the routes send', () => {
    expect(httpStatusFor({ status: 'PENDING', commandId: 'x' })).toBe(202);
    expect(httpStatusFor({ status: 'REPLIED', reply: { ...ok('x'), status: 'REJECTED' } })).toBe(422);
    expect(httpStatusFor({ status: 'REPLIED', reply: ok('x') })).toBe(201);
    expect(httpStatusFor({ status: 'REPLIED', reply: ok('x') }, 200)).toBe(200);
  });
});
