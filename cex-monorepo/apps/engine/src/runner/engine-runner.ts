import type { ChainableCommander, Redis } from 'ioredis';
import { GROUP, STREAM } from '@cex/types';
import type { Registry } from '@cex/metrics';
import { checkBook, checkInvariants, processCommand, type EngineState } from '../engine/index.js';
import { decodeCommand, encode, type StreamEntry } from './codec.js';
import type { Persistence } from '../persistence/index.js';
import { EngineMetrics } from './metrics.js';
import { buildReply } from './reply.js';

export interface RunnerLogger {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

export interface RunnerOptions {
  /** Consumer name inside the `engine` group. */
  consumer?: string;
  /** XREADGROUP COUNT. */
  batchSize?: number;
  /** XREADGROUP BLOCK, in milliseconds. Also bounds how long stop() waits. */
  blockMs?: number;
  /** engine.events keeps this much history (Phase 8 step 6: 7 days). */
  eventsRetentionMs?: number;
  /** engine.replies is capped near this length; the gateway only needs recent replies. */
  repliesMaxLen?: number;
  /** How often the streams are trimmed. */
  trimIntervalMs?: number;
  /** Engine clock. Only the runner reads time; process() is given it. */
  now?: () => number;
  logger?: RunnerLogger;
  /** Phase 10: journals every command before it is processed and snapshots. Without it the engine is memory-only. */
  persistence?: Persistence;
  /** Where to report Prometheus metrics. Without one nothing is measured. */
  registry?: Registry;
  /**
   * How often the full invariant sweep (conservation, locks, every book) runs while the engine is idle between
   * batches. A failure is counted and stops the engine: state that breaks an invariant must not keep matching orders.
   * 0 turns the sweep off. Default 60 s.
   */
  invariantCheckEveryMs?: number;
}

type ReadResult = [stream: string, entries: StreamEntry[]][] | null;

const silent: RunnerLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * The engine's I/O loop (Phase 8): reads engine.commands through the `engine` consumer group, assigns
 * sequence numbers, runs the pure process(), and writes replies, events and acknowledgements.
 *
 * Each batch is committed with one MULTI, and the XACKs are inside it. A command is therefore either
 * pending with nothing published, or acknowledged with its reply and events published; there is no state
 * in between. Pending entries found at start are processed again: process() recognises them by commandId
 * and returns the original events, which are published then because they never were.
 */
export class EngineRunner {
  readonly consumer: string;
  private readonly batchSize: number;
  private readonly blockMs: number;
  private readonly eventsRetentionMs: number;
  private readonly repliesMaxLen: number;
  private readonly trimIntervalMs: number;
  private readonly now: () => number;
  private readonly log: RunnerLogger;
  private readonly persistence: Persistence | undefined;
  private readonly metrics: EngineMetrics | undefined;
  private readonly invariantCheckEveryMs: number;
  private lastInvariantCheckAt = 0;
  private lastQueueReadAt = 0;
  private running = false;
  private loop: Promise<void> | null = null;
  private lastAckedId: string | null = null;
  private lastTrimAt = 0;

  constructor(private readonly redis: Redis, readonly state: EngineState, options: RunnerOptions = {}) {
    this.consumer = options.consumer ?? 'engine-1';
    this.batchSize = options.batchSize ?? 100;
    this.blockMs = options.blockMs ?? 1000;
    this.eventsRetentionMs = options.eventsRetentionMs ?? 7 * 24 * 60 * 60 * 1000;
    this.repliesMaxLen = options.repliesMaxLen ?? 100_000;
    this.trimIntervalMs = options.trimIntervalMs ?? 1000;
    this.now = options.now ?? Date.now;
    this.log = options.logger ?? silent;
    this.persistence = options.persistence;
    this.metrics = options.registry ? new EngineMetrics(options.registry, state, options.persistence ? () => options.persistence!.journaled : undefined) : undefined;
    this.invariantCheckEveryMs = options.invariantCheckEveryMs ?? 60_000;
    this.lastInvariantCheckAt = (options.now ?? Date.now)();
  }

  /**
   * Creates engine.commands and the `engine` group if they do not exist. The group starts at `0`, not `$`,
   * so commands the gateway queued before the engine's first start are processed instead of skipped.
   */
  async init(): Promise<void> {
    try {
      await this.redis.xgroup('CREATE', STREAM.COMMANDS, GROUP.ENGINE, '0', 'MKSTREAM');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('BUSYGROUP')) throw error;
    }
  }

  /** Step 7: work through entries this consumer read earlier but never acknowledged. Returns how many. */
  async recoverPending(): Promise<number> {
    let total = 0;
    for (;;) {
      const result = (await this.redis.xreadgroup(
        'GROUP', GROUP.ENGINE, this.consumer, 'COUNT', this.batchSize, 'STREAMS', STREAM.COMMANDS, '0',
      )) as ReadResult;
      const entries = result?.[0]?.[1] ?? [];
      if (entries.length === 0) break;
      await this.processBatch(entries, true);
      total += entries.length;
    }
    if (total > 0) this.log.warn({ count: total }, 'Recovered unacknowledged commands');
    return total;
  }

  /** Reads and processes at most one batch of new commands. Returns how many entries it handled. */
  async pollOnce(blockMs = this.blockMs): Promise<number> {
    const result = (await this.redis.xreadgroup(
      'GROUP', GROUP.ENGINE, this.consumer, 'COUNT', this.batchSize, 'BLOCK', blockMs, 'STREAMS', STREAM.COMMANDS, '>',
    )) as ReadResult;
    const entries = result?.[0]?.[1] ?? [];
    if (entries.length > 0) await this.processBatch(entries, false);
    await this.trimIfDue();
    await this.observeQueue();
    this.checkInvariantsIfDue();
    return entries.length;
  }

  /** init, pending recovery, then the read loop until stop(). Resolves once the loop is running. */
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
      this.log.error({ err: error }, 'Engine runner stopped on an error');
    });
    this.log.info({ consumer: this.consumer, seq: this.state.seq.toString() }, 'Engine runner started');
  }

  /** Finishes the batch in progress (at most one BLOCK interval) and stops. Nothing is left unacknowledged. */
  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
    this.loop = null;
  }

  /** Settles when the loop ends, rejecting if it ended on an error. */
  get done(): Promise<void> {
    return this.loop ?? Promise.resolve();
  }

  protected async processBatch(entries: StreamEntry[], recovering: boolean): Promise<void> {
    const multi = this.redis.multi();
    let lastProcessed: string | null = null;
    try {
      for (const [id, fields] of entries) {
        this.processEntry(multi, id, fields, recovering);
        lastProcessed = id;
      }
    } finally {
      // An invariant violation throws out of process(). Whatever the batch completed before it is still
      // published and acknowledged, and the error then stops the engine.
      if (lastProcessed !== null) {
        // Durable before acknowledged: the journal is synced (per ENGINE_FSYNC_MS) before the MULTI acks.
        this.persistence?.commit(this.state);
        await this.commit(multi);
        this.lastAckedId = lastProcessed;
      }
    }
  }

  /** Reads engine.commands' length about once a second for the queue-depth gauge. It never blocks processing. */
  private async observeQueue(): Promise<void> {
    if (!this.metrics) return;
    const now = this.now();
    if (now - this.lastQueueReadAt < 1000) return;
    this.lastQueueReadAt = now;
    try {
      this.metrics.setQueueDepth(await this.redis.xlen(STREAM.COMMANDS));
    } catch {
      // A failed read leaves the last value; the next batch will notice a broken connection anyway.
    }
  }

  /** The runtime check of Section 3.5's invariants. Synchronous and between batches, so it never sees half a command. */
  checkInvariantsIfDue(force = false): void {
    if (this.invariantCheckEveryMs <= 0 && !force) return;
    const now = this.now();
    if (!force && now - this.lastInvariantCheckAt < this.invariantCheckEveryMs) return;
    this.lastInvariantCheckAt = now;
    try {
      for (const [symbol, market] of this.state.markets) checkBook(market.book, symbol);
      checkInvariants(this.state);
      this.metrics?.checkFinished(true, now);
    } catch (error) {
      this.metrics?.checkFinished(false, now);
      this.log.error({ err: error, seq: this.state.seq.toString() }, 'Invariant check failed; stopping the engine');
      throw error;
    }
  }

  private processEntry(multi: ChainableCommander, id: string, fields: string[] | null, recovering: boolean): void {
    const decoded = decodeCommand(fields);
    if (!decoded.ok) {
      this.log.error({ streamId: id, commandId: decoded.commandId, reason: decoded.reason }, 'Dropped malformed command');
      this.metrics?.command('malformed', null);
      multi.xack(STREAM.COMMANDS, GROUP.ENGINE, id);
      return;
    }
    const { command } = decoded;
    // The journal record is written first and fixes the sequence number and clock this command is given.
    const context = this.persistence?.record(this.state, command, id, this.now())
      ?? { engineSeq: this.state.seq + 1n, now: this.now() };
    const started = this.metrics ? performance.now() : 0;
    const result = processCommand(this.state, command, context);
    const reply = buildReply(command, result.events, this.state.seq);
    this.metrics?.command(result.replayed ? 'replayed' : reply.status === 'REJECTED' ? 'rejected' : 'applied', this.metrics ? (performance.now() - started) / 1000 : null);
    // A duplicate sent by a client gets only the reply; its events went out the first time. A pending entry
    // being recovered was never committed, so its events go out now.
    if (!result.replayed || recovering) {
      for (const event of result.events) multi.xadd(STREAM.EVENTS, '*', ...encode(event));
    }
    multi.xadd(STREAM.REPLIES, 'MAXLEN', '~', this.repliesMaxLen, '*', ...encode(reply));
    multi.xack(STREAM.COMMANDS, GROUP.ENGINE, id);
  }

  /** One round trip, all or nothing. Tests override it to simulate a crash before the commit. */
  protected async commit(multi: ChainableCommander): Promise<void> {
    const results = await multi.exec();
    if (results === null) throw new Error('Engine commit was aborted.');
    for (const [error] of results) if (error) throw error;
  }

  /**
   * Step 6. Acknowledged commands are no longer needed (the journal, when enabled, is the durability point), and engine.events keeps a time window. Both trims are approximate (`~`), which
   * lets Redis drop whole nodes cheaply; a few extra entries may remain.
   */
  private async trimIfDue(): Promise<void> {
    const now = this.now();
    if (now - this.lastTrimAt < this.trimIntervalMs) return;
    this.lastTrimAt = now;
    const pipeline = this.redis.pipeline();
    if (this.lastAckedId !== null) pipeline.xtrim(STREAM.COMMANDS, 'MINID', '~', this.lastAckedId);
    pipeline.xtrim(STREAM.EVENTS, 'MINID', '~', `${Math.max(0, now - this.eventsRetentionMs)}-0`);
    await pipeline.exec();
  }
}
