import type { Redis } from 'ioredis';
import { STREAM, STREAM_FIELD, type Command, type EngineReply } from '@cex/types';
import { AppError } from '../errors/app-error.js';

export interface EngineClientOptions {
  /** How long send() waits for the engine's reply before answering PENDING (Phase 8: 2 s). */
  timeoutMs?: number;
  /** Above this engine.commands length, send() refuses with 503 instead of queueing (MAX_QUEUE_LEN). */
  maxQueueLen: number;
  /** XREAD BLOCK for the reply reader, in milliseconds. Also bounds how long stop() waits. */
  blockMs?: number;
  /**
   * How long a measured queue length is reused. Backpressure is approximate anyway, and measuring on
   * every send would add a round trip to every request. 0 measures every time.
   */
  queueCheckMs?: number;
}

export type SendResult =
  | { status: 'REPLIED'; reply: EngineReply }
  /** The engine did not answer in time. The command is queued and will still be processed. */
  | { status: 'PENDING'; commandId: string };

type ReadResult = [stream: string, entries: [id: string, fields: string[]][]][] | null;

/**
 * The gateway's side of the engine streams. send() appends to engine.commands and waits for the matching
 * engine.replies entry.
 *
 * Replies are read with plain XREAD, not a consumer group, so every gateway instance sees every reply and
 * resolves the ones it is waiting for. One reader per process serves all waiting requests. It needs its
 * own connection because XREAD BLOCK holds the connection it runs on.
 */
export class EngineClient {
  private readonly timeoutMs: number;
  private readonly maxQueueLen: number;
  private readonly blockMs: number;
  private readonly queueCheckMs: number;
  private queueLen: Promise<number> | null = null;
  private queueLenAt = 0;
  private readonly waiters = new Map<string, Set<(reply: EngineReply) => void>>();
  private running = false;
  private reader: Promise<void> | null = null;
  private lastId = '0-0';

  constructor(private readonly redis: Redis, private readonly replyConnection: Redis, options: EngineClientOptions) {
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.maxQueueLen = options.maxQueueLen;
    this.blockMs = options.blockMs ?? 1000;
    this.queueCheckMs = options.queueCheckMs ?? 50;
  }

  /** Starts reading replies from the current end of engine.replies. */
  async start(): Promise<void> {
    if (this.running) return;
    const last = (await this.replyConnection.xrevrange(STREAM.REPLIES, '+', '-', 'COUNT', 1))[0];
    this.lastId = last ? last[0] : '0-0';
    this.running = true;
    this.reader = this.readReplies();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.reader;
    this.reader = null;
  }

  /** Number of requests currently waiting for a reply. */
  get waiting(): number {
    return this.waiters.size;
  }

  async send(command: Command): Promise<SendResult> {
    if (!this.running) throw new Error('EngineClient.send() called before start().');
    const queued = await this.queueLength();
    if (queued > this.maxQueueLen) {
      throw new AppError('ENGINE_BUSY', 503, 'The exchange is busy. Try again shortly.', { queued });
    }

    // Register before XADD: the reply can arrive before XADD's own response does.
    let resolveReply!: (reply: EngineReply) => void;
    const replied = new Promise<EngineReply>((resolve) => { resolveReply = resolve; });
    const set = this.waiters.get(command.commandId) ?? new Set();
    set.add(resolveReply);
    this.waiters.set(command.commandId, set);

    let timer: NodeJS.Timeout | undefined;
    try {
      await this.redis.xadd(STREAM.COMMANDS, '*', STREAM_FIELD, JSON.stringify(command));
      const timedOut = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.timeoutMs); });
      const reply = await Promise.race([replied, timedOut]);
      return reply === null ? { status: 'PENDING', commandId: command.commandId } : { status: 'REPLIED', reply };
    } finally {
      clearTimeout(timer);
      set.delete(resolveReply);
      if (set.size === 0 && this.waiters.get(command.commandId) === set) this.waiters.delete(command.commandId);
    }
  }

  /** engine.commands length, shared by concurrent sends for `queueCheckMs`. */
  private queueLength(): Promise<number> {
    const now = Date.now();
    if (this.queueLen === null || now - this.queueLenAt >= this.queueCheckMs) {
      this.queueLenAt = now;
      this.queueLen = this.redis.xlen(STREAM.COMMANDS);
      this.queueLen.catch(() => { this.queueLen = null; });
    }
    return this.queueLen;
  }

  private async readReplies(): Promise<void> {
    while (this.running) {
      let result: ReadResult;
      try {
        result = (await this.replyConnection.xread(
          'COUNT', 1000, 'BLOCK', this.blockMs, 'STREAMS', STREAM.REPLIES, this.lastId,
        )) as ReadResult;
      } catch {
        // Lost connection: ioredis reconnects; waiters fall back to PENDING through their timeouts.
        if (this.running) await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      for (const [id, fields] of result?.[0]?.[1] ?? []) {
        this.lastId = id;
        const reply = parseReply(fields);
        if (!reply) continue;
        for (const resolve of this.waiters.get(reply.commandId) ?? []) resolve(reply);
      }
    }
  }
}

function parseReply(fields: string[]): EngineReply | null {
  const index = fields.indexOf(STREAM_FIELD);
  const raw = index >= 0 && index % 2 === 0 ? fields[index + 1] : undefined;
  if (raw === undefined) return null;
  try {
    const reply = JSON.parse(raw) as EngineReply;
    return typeof reply.commandId === 'string' ? reply : null;
  } catch {
    return null;
  }
}

/**
 * HTTP status for a send() result: 202 while the engine has not answered, 422 when it rejected the
 * command, otherwise `success` (201 for a new order, 200 for others). Phase 9 routes use this.
 */
export function httpStatusFor(result: SendResult, success = 201): number {
  if (result.status === 'PENDING') return 202;
  return result.reply.status === 'REJECTED' ? 422 : success;
}
