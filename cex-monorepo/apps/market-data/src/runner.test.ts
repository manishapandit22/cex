import { describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { CHAN, GROUP, KEY, STREAM, STREAM_FIELD, type Event } from '@cex/types';
import { SYMBOL } from '../../engine/src/test-utils/harness.js';
import { MarketData } from './market-data.js';
import { Registry } from '@cex/metrics';
import { MarketDataRunner } from './runner.js';

type Entry = [string, string[]];

class FakeRedis {
  log: string[] = [];
  kv = new Map<string, string>();
  groupCalls: unknown[][] = [];
  constructor(public queue: Entry[], private readonly groupExists = false) {}
  async get(key: string): Promise<string | null> { return this.kv.get(key) ?? null; }
  async set(key: string, value: string): Promise<void> { this.kv.set(key, value); this.log.push(`checkpoint:${key}`); }
  async xgroup(...args: unknown[]): Promise<void> {
    this.groupCalls.push(args);
    if (args[0] === 'CREATE' && this.groupExists) throw new Error('BUSYGROUP Consumer Group name already exists');
  }
  async xreadgroup(...args: Array<string | number>): Promise<unknown> {
    if (args.at(-1) === '0') return null; // nothing pending
    const batch = this.queue.splice(0, Number(args[args.indexOf('COUNT') + 1]));
    return batch.length > 0 ? [[STREAM.EVENTS, batch]] : null;
  }
  async xack(_s: string, _g: string, ...ids: string[]): Promise<number> { this.log.push(`ack:${ids.join(',')}`); return ids.length; }
  pipeline() {
    const calls: string[] = [];
    const chain = {
      set: (key: string) => { calls.push(`set:${key}`); return chain; },
      publish: (channel: string) => { calls.push(`publish:${channel}`); return chain; },
      exec: async () => { this.log.push(...calls); return calls.map(() => [null, 'OK']); },
    };
    return chain;
  }
}

const entry = (id: string, event: Event): Entry => [id, [STREAM_FIELD, JSON.stringify(event)]];
const tradeEvent = (seq: number, ts: number): Event => ({
  engineSeq: String(seq), commandId: `c${seq}`, type: 'TRADE', ts,
  data: { market: SYMBOL, price: '100', quantity: '1', quoteAmount: '100', makerOrderId: 'm', takerOrderId: 't', makerUserId: 'a', takerUserId: 'b', takerSide: 'BUY' },
});
const asRedis = (fake: FakeRedis): Redis => fake as unknown as Redis;

describe('MarketDataRunner', () => {
  it('writes what the batch produced before it acknowledges, and saves a checkpoint when idle', async () => {
    const fake = new FakeRedis([entry('1-0', tradeEvent(1, 1_700_000_000_000)), entry('2-0', tradeEvent(2, 1_700_000_000_500))]);
    let clock = 1_700_000_000_000;
    const runner = new MarketDataRunner(asRedis(fake), new MarketData(), { now: () => clock, checkpointEveryMs: 0 });
    await runner.init();
    expect(fake.groupCalls[0]).toEqual(['CREATE', STREAM.EVENTS, GROUP.MD, '0', 'MKSTREAM']);
    await runner.pollOnce(1);

    const ack = fake.log.findIndex((line) => line.startsWith('ack:'));
    expect(fake.log.slice(0, ack)).toContain(`publish:${CHAN.trade(SYMBOL)}`);
    expect(fake.log.slice(0, ack)).toContain(`set:${KEY.ticker(SYMBOL)}`);
    expect(fake.log[ack]).toBe('ack:1-0,2-0');
    expect(fake.log).toContain(`checkpoint:${KEY.mdCheckpoint}`);
    clock += 1;
  });

  it('resumes from a checkpoint: moves the group back to it and does not count replayed trades twice', async () => {
    const first = new FakeRedis([entry('1-0', tradeEvent(1, 1_700_000_000_000))]);
    const runner = new MarketDataRunner(asRedis(first), new MarketData(), { now: () => 1_700_000_000_000, checkpointEveryMs: 0 });
    await runner.init();
    await runner.pollOnce(1);
    const saved = first.kv.get(KEY.mdCheckpoint)!;
    expect(JSON.parse(saved).streamId).toBe('1-0');

    // After a restart the group exists; the stream is read again from the checkpoint, including event 1.
    const second = new FakeRedis([entry('2-0', tradeEvent(1, 1_700_000_000_000)), entry('3-0', tradeEvent(2, 1_700_000_000_100))], true);
    second.kv.set(KEY.mdCheckpoint, saved);
    const { md, resumeFrom } = await MarketDataRunner.resume(asRedis(second));
    expect(resumeFrom).toBe('1-0');
    const resumed = new MarketDataRunner(asRedis(second), md, { now: () => 1_700_000_000_200 });
    await resumed.init(resumeFrom);
    expect(second.groupCalls.at(-1)).toEqual(['SETID', STREAM.EVENTS, GROUP.MD, '1-0']);
    await resumed.pollOnce(1);
    const ticker = JSON.parse(second.log.length > 0 ? JSON.stringify(md.tick(1_700_000_005_000).find((p) => p.kind === 'set')) : '{}') as { value: string };
    expect(JSON.parse(ticker.value).volume24h).toBe('2'); // two distinct trades, not three
  });

  it('skips malformed entries and still acknowledges them', async () => {
    const fake = new FakeRedis([['1-0', [STREAM_FIELD, 'nope']], entry('2-0', tradeEvent(1, 1_700_000_000_000))]);
    const runner = new MarketDataRunner(asRedis(fake), new MarketData(), { now: () => 1_700_000_000_000 });
    await runner.init();
    await runner.pollOnce(1);
    expect(fake.log).toContain('ack:1-0,2-0');
    expect(fake.log).toContain(`publish:${CHAN.trade(SYMBOL)}`);
  });

  it('reports events consumed, how far behind it is, and how old its last checkpoint is', async () => {
    const fake = new FakeRedis([entry('1-0', tradeEvent(1, 1_700_000_000_000)), entry('2-0', tradeEvent(2, 1_700_000_001_000))]);
    let clock = 1_700_000_003_000;
    const registry = new Registry();
    const runner = new MarketDataRunner(asRedis(fake), new MarketData(), { now: () => clock, checkpointEveryMs: 0, registry });
    const value = (name: string): string | undefined => new RegExp(`^${name} (\\S+)$`, 'm').exec(registry.render())?.[1];
    expect(value('md_events_total')).toBe('0');
    expect(value('md_lag_seconds')).toBe('0'); // nothing consumed yet is not "behind"
    await runner.init();
    await runner.pollOnce(1);
    expect(value('md_events_total')).toBe('2');
    expect(value('md_lag_seconds')).toBe('2'); // the newest event is two seconds old
    expect(value('md_last_engine_seq')).toBe('2');
    expect(value('md_checkpoint_age_seconds')).toBe('0');
    clock += 5_000;
    expect(value('md_lag_seconds')).toBe('7');
    expect(value('md_checkpoint_age_seconds')).toBe('5');
  });
});
