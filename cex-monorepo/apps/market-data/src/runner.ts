import type { Redis } from 'ioredis';
import type { Counter, Gauge, Registry } from '@cex/metrics';
import { GROUP, KEY, STREAM, STREAM_FIELD, type Event } from '@cex/types';
import { MarketData, type Checkpoint, type MarketDataOptions, type Publication } from './market-data.js';

export interface RunnerLogger {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

export interface RunnerOptions {
  consumer?: string;
  batchSize?: number;
  /** XREADGROUP BLOCK. Also how often depth windows and tickers are checked while the stream is quiet. */
  blockMs?: number;
  /** How often state is saved to Redis so a restart does not have to replay the whole stream. */
  checkpointEveryMs?: number;
  now?: () => number;
  logger?: RunnerLogger;
  /** Where to report Prometheus metrics. Without one nothing is measured. */
  registry?: Registry;
}

interface SavedCheckpoint { streamId: string; state: Checkpoint; }
type StreamEntry = [id: string, fields: string[]];
type ReadResult = [stream: string, entries: StreamEntry[]][] | null;

const silent: RunnerLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** The saved state and the stream id it covers, or null when there is none (or it cannot be read). */
export async function loadCheckpoint(redis: Redis): Promise<SavedCheckpoint | null> {
  const raw = await redis.get(KEY.mdCheckpoint);
  if (raw === null) return null;
  try {
    const saved = JSON.parse(raw) as SavedCheckpoint;
    return typeof saved.streamId === 'string' && saved.state ? saved : null;
  } catch {
    return null;
  }
}

function decode(fields: string[]): Event | null {
  const at = fields.indexOf(STREAM_FIELD);
  if (at === -1) return null;
  try {
    const event = JSON.parse(fields[at + 1] as string) as Event;
    return typeof event.engineSeq === 'string' && typeof event.type === 'string' && typeof event.data === 'object' ? event : null;
  } catch {
    return null;
  }
}

/**
 * Reads engine.events through the `md` group, feeds MarketData, writes what it returns and acknowledges.
 * Delivery is at least once: a crash after publishing but before the acknowledgement republishes that batch
 * (trades and candles can repeat on the wire; the stored state does not double count them).
 */
export class MarketDataRunner {
  readonly consumer: string;
  private readonly batchSize: number;
  private readonly blockMs: number;
  private readonly checkpointEveryMs: number;
  private readonly now: () => number;
  private readonly log: RunnerLogger;
  private running = false;
  private loop: Promise<void> | null = null;
  private lastStreamId: string | null = null;
  private lastCheckpointAt = 0;
  private lastCheckpointedSeq = -1n;
  private readonly eventsTotal: Counter | undefined;
  private readonly lag: Gauge | undefined;
  private lastEventTs = 0;
  private checkpointedAt = 0;

  constructor(private readonly redis: Redis, readonly md: MarketData, options: RunnerOptions = {}) {
    this.consumer = options.consumer ?? 'md-1';
    this.batchSize = options.batchSize ?? 500;
    this.blockMs = options.blockMs ?? 50;
    this.checkpointEveryMs = options.checkpointEveryMs ?? 5000;
    this.now = options.now ?? Date.now;
    this.log = options.logger ?? silent;
    const registry = options.registry;
    if (registry) {
      this.eventsTotal = registry.counter('md_events_total', 'Engine events consumed.');
      this.lag = registry.gauge('md_lag_seconds', 'How far behind the engine market data is: now minus the time of the last event it applied.');
      this.lag.collect(() => (this.lastEventTs === 0 ? 0 : Math.max(0, (this.now() - this.lastEventTs) / 1000)));
      registry.gauge('md_last_engine_seq', 'Engine sequence of the last event applied.').collect(() => Number(this.md.lastSeq));
      registry.gauge('md_checkpoint_age_seconds', 'Seconds since the state was last saved to Redis.').collect(() => (this.checkpointedAt === 0 ? 0 : (this.now() - this.checkpointedAt) / 1000));
    }
  }

  /** Builds MarketData from the saved checkpoint, if any. Pair with `init({ resumeFrom })`. */
  static async resume(redis: Redis, options: MarketDataOptions = {}): Promise<{ md: MarketData; resumeFrom: string | null }> {
    const saved = await loadCheckpoint(redis);
    return saved ? { md: MarketData.restore(saved.state, options), resumeFrom: saved.streamId } : { md: new MarketData(options), resumeFrom: null };
  }

  /**
   * Creates the `md` group at 0 (so a first start rebuilds from everything retained). With a checkpoint the
   * group is moved to the id the checkpoint covers, and everything after it is read again.
   */
  async init(resumeFrom: string | null = null): Promise<void> {
    try {
      await this.redis.xgroup('CREATE', STREAM.EVENTS, GROUP.MD, resumeFrom ?? '0', 'MKSTREAM');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('BUSYGROUP')) throw error;
      if (resumeFrom !== null) await this.redis.xgroup('SETID', STREAM.EVENTS, GROUP.MD, resumeFrom);
    }
    this.lastStreamId = resumeFrom;
  }

  async recoverPending(): Promise<number> {
    let total = 0;
    for (;;) {
      const result = (await this.redis.xreadgroup(
        'GROUP', GROUP.MD, this.consumer, 'COUNT', this.batchSize, 'STREAMS', STREAM.EVENTS, '0',
      )) as ReadResult;
      const entries = result?.[0]?.[1] ?? [];
      if (entries.length === 0) break;
      await this.processBatch(entries);
      total += entries.length;
    }
    return total;
  }

  async pollOnce(blockMs = this.blockMs): Promise<number> {
    const result = (await this.redis.xreadgroup(
      'GROUP', GROUP.MD, this.consumer, 'COUNT', this.batchSize, 'BLOCK', blockMs, 'STREAMS', STREAM.EVENTS, '>',
    )) as ReadResult;
    const entries = result?.[0]?.[1] ?? [];
    if (entries.length > 0) await this.processBatch(entries);
    else await this.write(this.md.tick(this.now()));
    await this.maybeCheckpoint();
    return entries.length;
  }

  async start(resumeFrom: string | null = null): Promise<void> {
    if (this.running) return;
    await this.init(resumeFrom);
    await this.recoverPending();
    this.running = true;
    this.loop = (async () => {
      while (this.running) await this.pollOnce();
    })();
    this.loop.catch((error: unknown) => {
      this.running = false;
      this.log.error({ err: error }, 'Market data stopped on an error');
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

  private async processBatch(entries: StreamEntry[]): Promise<void> {
    const events: Event[] = [];
    for (const [id, fields] of entries) {
      const event = decode(fields);
      if (event) events.push(event);
      else this.log.error({ streamId: id }, 'Skipped malformed event');
    }
    const now = this.now();
    await this.write([...this.md.handle(events, now), ...this.md.tick(now)]);
    this.eventsTotal?.inc({}, events.length);
    const newest = events.at(-1);
    if (newest) this.lastEventTs = newest.ts;
    await this.redis.xack(STREAM.EVENTS, GROUP.MD, ...entries.map(([id]) => id));
    this.lastStreamId = entries.at(-1)![0];
  }

  private async write(publications: Publication[]): Promise<void> {
    if (publications.length === 0) return;
    const pipeline = this.redis.pipeline();
    for (const item of publications) {
      if (item.kind === 'set') pipeline.set(item.key, item.value);
      else pipeline.publish(item.channel, item.payload);
    }
    const results = await pipeline.exec();
    for (const [error] of results ?? []) if (error) throw error;
  }

  /** Saves state when it is due and consistent (no depth window open). */
  private async maybeCheckpoint(): Promise<void> {
    const now = this.now();
    if (this.lastStreamId === null || now - this.lastCheckpointAt < this.checkpointEveryMs) return;
    if (!this.md.settled || this.md.lastSeq === this.lastCheckpointedSeq) return;
    const saved: SavedCheckpoint = { streamId: this.lastStreamId, state: this.md.checkpoint() };
    await this.redis.set(KEY.mdCheckpoint, JSON.stringify(saved));
    this.lastCheckpointAt = now;
    this.checkpointedAt = now;
    this.lastCheckpointedSeq = this.md.lastSeq;
  }
}
