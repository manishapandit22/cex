import type { Redis } from 'ioredis';
import { GROUP, STREAM, STREAM_FIELD, type Event } from '@cex/types';
import { Metrics } from './metrics.js';
import { toOperations } from './project.js';
import type { ProjectionStore } from './store.js';

export interface WorkerLogger {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

export interface WorkerOptions {
  consumer?: string;
  /** Step 1: up to 500 events... */
  batchSize?: number;
  /** ...or 50 ms, whichever comes first. */
  blockMs?: number;
  /** Step 4: attempts per event before it goes to the dead stream. */
  maxAttempts?: number;
  now?: () => number;
  logger?: WorkerLogger;
  metrics?: Metrics;
}

type StreamEntry = [id: string, fields: string[]];
type ReadResult = [stream: string, entries: StreamEntry[]][] | null;

const silent: WorkerLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function rawField(fields: string[]): string | undefined {
  for (let index = 0; index + 1 < fields.length; index += 2) if (fields[index] === STREAM_FIELD) return fields[index + 1];
  return undefined;
}

function decodeEvent(fields: string[] | null): Event | string {
  const raw = fields === null ? undefined : rawField(fields);
  if (raw === undefined) return 'missing data field';
  try {
    const event = JSON.parse(raw) as Event;
    if (typeof event.engineSeq !== 'string' || typeof event.type !== 'string' || typeof event.data !== 'object') return 'not an event';
    return event;
  } catch {
    return 'data is not JSON';
  }
}

/**
 * Mirrors engine.events into Postgres (Phase 11). A batch is applied in one transaction and acknowledged
 * only after it commits. Every write is idempotent, so a crash between commit and XACK just replays the
 * batch into the same rows. A batch that fails is retried event by event; an event that still fails after
 * `maxAttempts` goes to engine.events.dead, unless the database itself is down, which stops the worker.
 */
export class DbWorker {
  readonly consumer: string;
  readonly metrics: Metrics;
  private readonly batchSize: number;
  private readonly blockMs: number;
  private readonly maxAttempts: number;
  private readonly now: () => number;
  private readonly log: WorkerLogger;
  private running = false;
  private loop: Promise<void> | null = null;

  constructor(private readonly redis: Redis, private readonly store: ProjectionStore, options: WorkerOptions = {}) {
    this.consumer = options.consumer ?? 'dbw-1';
    this.batchSize = options.batchSize ?? 500;
    this.blockMs = options.blockMs ?? 50;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.now = options.now ?? Date.now;
    this.log = options.logger ?? silent;
    this.metrics = options.metrics ?? new Metrics();
  }

  /** Creates the `dbw` group at 0, so a worker that starts late still projects everything retained. */
  async init(): Promise<void> {
    try {
      await this.redis.xgroup('CREATE', STREAM.EVENTS, GROUP.DBW, '0', 'MKSTREAM');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('BUSYGROUP')) throw error;
    }
  }

  /** Entries read but never acknowledged by an earlier run of this consumer. */
  async recoverPending(): Promise<number> {
    let total = 0;
    for (;;) {
      const result = (await this.redis.xreadgroup(
        'GROUP', GROUP.DBW, this.consumer, 'COUNT', this.batchSize, 'STREAMS', STREAM.EVENTS, '0',
      )) as ReadResult;
      const entries = result?.[0]?.[1] ?? [];
      if (entries.length === 0) break;
      await this.processEntries(entries);
      total += entries.length;
    }
    if (total > 0) this.log.warn({ count: total }, 'Reprocessed unacknowledged events');
    return total;
  }

  async pollOnce(blockMs = this.blockMs): Promise<number> {
    const result = (await this.redis.xreadgroup(
      'GROUP', GROUP.DBW, this.consumer, 'COUNT', this.batchSize, 'BLOCK', blockMs, 'STREAMS', STREAM.EVENTS, '>',
    )) as ReadResult;
    const entries = result?.[0]?.[1] ?? [];
    if (entries.length > 0) await this.processEntries(entries);
    return entries.length;
  }

  async start(): Promise<void> {
    if (this.running) return;
    await this.init();
    await this.recoverPending();
    this.running = true;
    this.loop = (async () => {
      while (this.running) await this.pollOnce();
    })();
    this.loop.catch((error: unknown) => {
      this.running = false;
      this.log.error({ err: error }, 'DB worker stopped on an error');
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
    this.loop = null;
  }

  get done(): Promise<void> {
    return this.loop ?? Promise.resolve();
  }

  async processEntries(entries: StreamEntry[]): Promise<void> {
    const good: Array<{ id: string; event: Event; raw: string }> = [];
    const malformed: Array<{ id: string; raw: string; reason: string }> = [];
    for (const [id, fields] of entries) {
      const decoded = decodeEvent(fields);
      if (typeof decoded === 'string') malformed.push({ id, raw: fields === null ? '' : (rawField(fields) ?? ''), reason: decoded });
      else good.push({ id, event: decoded, raw: rawField(fields) ?? '' });
    }
    for (const bad of malformed) await this.deadLetter(bad.id, bad.raw, bad.reason, 0);

    if (good.length > 0) {
      try {
        await this.store.apply(toOperations(good.map((entry) => entry.event)));
        await this.redis.xack(STREAM.EVENTS, GROUP.DBW, ...good.map((entry) => entry.id));
      } catch (error) {
        this.log.warn({ err: error, size: good.length }, 'Batch failed; retrying event by event');
        for (const entry of good) await this.processSingly(entry);
      }
    }
    this.metrics.lastBatchSize = entries.length;
    this.metrics.eventsTotal += entries.length;
    const last = good.at(-1)?.event;
    if (last) {
      this.metrics.lagSeconds = Math.max(0, (this.now() - last.ts) / 1000);
      this.metrics.lastEngineSeq = Math.max(this.metrics.lastEngineSeq, Number(last.engineSeq));
    }
  }

  private async processSingly(entry: { id: string; event: Event; raw: string }): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        await this.store.apply(toOperations([entry.event]));
        await this.redis.xack(STREAM.EVENTS, GROUP.DBW, entry.id);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    // A dead database fails every event the same way; that is an outage, not poison. Stop and keep the event pending.
    await this.store.ping();
    await this.deadLetter(entry.id, entry.raw, lastError instanceof Error ? lastError.message : String(lastError), this.maxAttempts);
  }

  private async deadLetter(id: string, raw: string, reason: string, attempts: number): Promise<void> {
    this.log.error({ streamId: id, reason, attempts }, 'Event moved to the dead stream');
    await this.redis.multi()
      .xadd(STREAM.DEAD, '*', STREAM_FIELD, raw, 'streamId', id, 'error', reason, 'attempts', String(attempts), 'at', String(this.now()))
      .xack(STREAM.EVENTS, GROUP.DBW, id)
      .exec();
    this.metrics.deadTotal += 1;
  }
}
