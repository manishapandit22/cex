import { describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { GROUP, STREAM, STREAM_FIELD, type Event } from '@cex/types';
import { simulate } from '../../engine/src/test-utils/simulate.js';
import { MemoryStore, type ProjectionStore } from './store.js';
import type { Operation } from './project.js';
import { DbWorker } from './worker.js';

type Entry = [string, string[]];

/** Just enough of ioredis for the worker: one stream, one group, and the dead stream. */
class FakeRedis {
  pending: Entry[] = [];
  acked: string[] = [];
  dead: string[][] = [];
  constructor(entries: Entry[]) { this.pending = entries; }
  async xgroup(): Promise<void> {}
  async xreadgroup(...args: Array<string | number>): Promise<unknown> {
    const batch = this.pending.splice(0, Number(args[args.indexOf('COUNT') + 1]));
    return batch.length > 0 ? [[STREAM.EVENTS, batch]] : null;
  }
  async xack(_stream: string, _group: string, ...ids: string[]): Promise<number> {
    this.acked.push(...ids);
    return ids.length;
  }
  multi() {
    const chain = {
      xadd: (_stream: string, _id: string, ...fields: string[]) => { this.dead.push(fields); return chain; },
      xack: (_stream: string, _group: string, id: string) => { this.acked.push(id); return chain; },
      exec: async () => [],
    };
    return chain;
  }
}

const toEntries = (events: Event[]): Entry[] =>
  events.map((event, index) => [`${index + 1}-0`, [STREAM_FIELD, JSON.stringify(event)]]);

const asRedis = (fake: FakeRedis): Redis => fake as unknown as Redis;

describe('DbWorker', () => {
  const { events } = simulate(5, 600);

  it('acknowledges a batch only after the store has committed it', async () => {
    const fake = new FakeRedis(toEntries(events));
    const order: string[] = [];
    const store = new MemoryStore();
    const original = store.apply.bind(store);
    store.apply = async (operations: Operation[]) => { order.push('apply'); await original(operations); };
    const xack = fake.xack.bind(fake);
    fake.xack = async (...args: [string, string, ...string[]]) => { order.push('ack'); return xack(...args); };
    const worker = new DbWorker(asRedis(fake), store, { batchSize: 100 });
    while ((await worker.pollOnce(1)) > 0);
    expect(order.slice(0, 4)).toEqual(['apply', 'ack', 'apply', 'ack']);
    expect(fake.acked).toHaveLength(events.length);
    expect(worker.metrics.eventsTotal).toBe(events.length);
    expect(worker.metrics.lastBatchSize).toBeGreaterThan(0);
  });

  it('reports the sequence of the newest event it projected, which with engine_seq gives lag in events', async () => {
    const fake = new FakeRedis(toEntries(events.slice(0, 50)));
    const worker = new DbWorker(asRedis(fake), new MemoryStore(), { batchSize: 20 });
    expect(worker.metrics.render()).toMatch(/^dbw_last_engine_seq 0$/m);
    while ((await worker.pollOnce(1)) > 0);
    expect(worker.metrics.lastEngineSeq).toBe(Number(events[49]!.engineSeq));
    expect(worker.metrics.render()).toContain(`dbw_last_engine_seq ${events[49]!.engineSeq}`);
  });

  it('leaves a batch unacknowledged when the store fails and the database is down', async () => {
    const fake = new FakeRedis(toEntries(events.slice(0, 20)));
    const store: ProjectionStore = {
      apply: async () => { throw new Error('connection refused'); },
      ping: async () => { throw new Error('connection refused'); },
    };
    const worker = new DbWorker(asRedis(fake), store);
    await expect(worker.pollOnce(1)).rejects.toThrow('connection refused');
    expect(fake.acked).toHaveLength(0);
    expect(fake.dead).toHaveLength(0);
  });

  it('moves a poison event to the dead stream after 3 attempts and projects everything else', async () => {
    const poisonSeq = events[40]!.engineSeq;
    const fake = new FakeRedis(toEntries(events.slice(0, 100)));
    const memory = new MemoryStore();
    let attempts = 0;
    const store: ProjectionStore = {
      ping: async () => {},
      apply: async (operations) => {
        const bad = operations.some((op) => 'engineSeq' in op && op.engineSeq.toString() === poisonSeq);
        if (bad) { attempts += 1; throw new Error('constraint violation'); }
        await memory.apply(operations);
      },
    };
    const worker = new DbWorker(asRedis(fake), store, { batchSize: 100 });
    await worker.pollOnce(1);
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(fake.dead).toHaveLength(1);
    expect(fake.dead[0]).toContain('constraint violation');
    expect(fake.acked).toHaveLength(100);
    expect(worker.metrics.deadTotal).toBe(1);
    expect(memory.orders.size).toBeGreaterThan(0);
  });

  it('dead-letters malformed entries without calling the store', async () => {
    const fake = new FakeRedis([['1-0', [STREAM_FIELD, 'not json']], ['2-0', ['other', 'x']]]);
    let calls = 0;
    const worker = new DbWorker(asRedis(fake), { apply: async () => { calls += 1; }, ping: async () => {} });
    await worker.pollOnce(1);
    expect(fake.dead).toHaveLength(2);
    expect(calls).toBe(0);
    expect(fake.acked).toEqual(['1-0', '2-0']);
    void GROUP;
  });
});
