import type {
  BalanceUpdateFrame, DepthSnapshotFrame, DepthUpdateFrame, KlineFrame, OrderUpdateFrame, TickerFrame, TradeFrame, WsErrorFrame,
} from '@cex/types';

export type WsStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

/** The part of the browser WebSocket the client uses; tests supply a fake. */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

export type DepthEvent =
  | { kind: 'snapshot'; frame: DepthSnapshotFrame }
  | { kind: 'update'; frame: DepthUpdateFrame }
  /** The stream skipped a sequence number; the client has asked for a fresh snapshot and drops updates until it arrives. */
  | { kind: 'resync' };

export type StreamFrame = TradeFrame | TickerFrame | KlineFrame | OrderUpdateFrame | BalanceUpdateFrame;

export interface WsClientOptions {
  url: string;
  createSocket?: (url: string) => SocketLike;
  /** Access token for the `user` stream; read again on every (re)connect. */
  getToken?: () => string | null;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** 0..1; injectable so backoff is testable. */
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
  onStatusChange?: (status: WsStatus) => void;
  /** The server rejected the token (expired or invalid): refresh it, then call reauth(). */
  onAuthError?: (code: string) => void;
}

const OPEN = 1;
const DEPTH = /^depth@(.+)$/;

/** Section 8.4: reconnect with exponential backoff and jitter, resubscribe, queue what was sent while offline, resync depth on a gap. */
export class WsClient {
  private socket: SocketLike | null = null;
  private status: WsStatus = 'idle';
  private attempt = 0;
  private wantOpen = false;
  private timer: unknown = null;
  private queue: string[] = [];
  private authenticated = false;
  /** Last depth sequence seen per stream, or null while waiting for a snapshot. */
  private readonly depthSeq = new Map<string, number | null>();
  private readonly handlers = new Map<string, Set<(frame: never) => void>>();
  private readonly listeners = new Set<(status: WsStatus) => void>();
  private lastMessage = 0;

  private readonly createSocket: (url: string) => SocketLike;
  private readonly random: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly now: () => number;

  constructor(private readonly options: WsClientOptions) {
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.random = options.random ?? Math.random;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.now = options.now ?? Date.now;
    if (options.onStatusChange) this.listeners.add(options.onStatusChange);
  }

  get currentStatus(): WsStatus { return this.status; }
  /** Time of the last message from the server, for the stale-data overlay. */
  get lastMessageAt(): number { return this.lastMessage; }
  isStale(thresholdMs = 10_000): boolean { return this.status === 'open' && this.now() - this.lastMessage > thresholdMs; }

  onStatusChange(listener: (status: WsStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setStatus(status: WsStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.listeners) listener(status);
  }

  connect(): void {
    this.wantOpen = true;
    if (this.socket || this.timer !== null) return;
    this.open();
  }

  close(): void {
    this.wantOpen = false;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      socket.close(1000);
    }
    this.setStatus('closed');
  }

  /** Delay before reconnect attempt n (0-based): full jitter over an exponentially growing cap. */
  backoffMs(attempt: number): number {
    const base = this.options.baseDelayMs ?? 500;
    const max = this.options.maxDelayMs ?? 15_000;
    return Math.floor(this.random() * Math.min(max, base * 2 ** attempt));
  }

  private open(): void {
    this.setStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    const socket = this.createSocket(this.options.url);
    this.socket = socket;
    this.authenticated = false;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.attempt = 0;
      this.lastMessage = this.now();
      this.setStatus('open');
      this.depthSeq.clear();
      this.resubscribe();
      const queued = this.queue;
      this.queue = [];
      for (const message of queued) socket.send(message);
    };
    socket.onmessage = (event) => {
      if (this.socket === socket && typeof event.data === 'string') this.receive(event.data);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.authenticated = false;
      if (!this.wantOpen) return;
      const delay = this.backoffMs(this.attempt);
      this.attempt += 1;
      this.setStatus('reconnecting');
      this.timer = this.setTimer(() => {
        this.timer = null;
        if (this.wantOpen) this.open();
      }, delay);
    };
    socket.onerror = () => { /* a close always follows; reconnecting is handled there */ };
  }

  /** Sends now if connected, otherwise holds the message until the socket opens. For messages that are not subscription state. */
  sendMessage(message: object): void {
    const text = JSON.stringify(message);
    if (this.socket && this.socket.readyState === OPEN) this.socket.send(text);
    else this.queue.push(text);
  }

  /**
   * Subscription messages are sent only while connected. Offline, the handler map is the record of what is wanted,
   * and opening the socket sends all of it (resubscribe), so queueing them as well would send everything twice.
   */
  private sendIfOpen(message: object): void {
    if (this.socket && this.socket.readyState === OPEN) this.socket.send(JSON.stringify(message));
  }

  private resubscribe(): void {
    const token = this.options.getToken?.() ?? null;
    const streams = [...this.handlers.keys()];
    const publicStreams = streams.filter((stream) => stream !== 'user');
    if (token && this.handlers.has('user')) this.direct({ method: 'AUTH', token });
    if (publicStreams.length > 0) this.direct({ method: 'SUBSCRIBE', params: publicStreams });
    for (const stream of publicStreams) if (DEPTH.test(stream)) this.depthSeq.set(stream, null);
    // The user stream needs AUTH accepted first; it is subscribed when `authenticated` arrives.
  }

  private direct(message: object): void {
    this.socket?.send(JSON.stringify(message));
  }

  /** Authenticates again after the token was refreshed, then restores the user stream. */
  reauth(): void {
    const token = this.options.getToken?.() ?? null;
    if (token) this.sendIfOpen({ method: 'AUTH', token });
  }

  /**
   * Subscribes to a stream: `depth@SOL_USDT`, `trade@…`, `ticker@…`, `kline_15m@…` or `user`. Returns the unsubscribe
   * function. Depth handlers receive snapshot / update / resync events; the others receive the raw frames.
   */
  subscribe(stream: 'user', handler: (frame: OrderUpdateFrame | BalanceUpdateFrame) => void): () => void;
  subscribe(stream: `depth@${string}`, handler: (event: DepthEvent) => void): () => void;
  subscribe(stream: `trade@${string}`, handler: (frame: TradeFrame) => void): () => void;
  subscribe(stream: `ticker@${string}`, handler: (frame: TickerFrame) => void): () => void;
  subscribe(stream: `kline_${string}@${string}`, handler: (frame: KlineFrame) => void): () => void;
  subscribe(stream: string, handler: (frame: never) => void): () => void {
    let set = this.handlers.get(stream);
    const first = !set;
    if (!set) {
      set = new Set();
      this.handlers.set(stream, set);
    }
    set.add(handler);
    if (first) {
      if (DEPTH.test(stream)) this.depthSeq.set(stream, null);
      if (stream === 'user') this.reauthIfOpen();
      else this.sendIfOpen({ method: 'SUBSCRIBE', params: [stream] });
    }
    return () => {
      const current = this.handlers.get(stream);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.handlers.delete(stream);
        this.depthSeq.delete(stream);
        this.sendIfOpen({ method: 'UNSUBSCRIBE', params: [stream] });
      }
    };
  }

  private reauthIfOpen(): void {
    if (this.status === 'open') this.reauth();
  }

  private emit(stream: string, frame: unknown): void {
    for (const handler of this.handlers.get(stream) ?? []) (handler as (value: unknown) => void)(frame);
  }

  private receive(text: string): void {
    this.lastMessage = this.now();
    let frame: { e?: string; [key: string]: unknown };
    try {
      frame = JSON.parse(text) as typeof frame;
    } catch {
      return;
    }
    switch (frame.e) {
      case 'depthSnapshot': {
        const f = frame as unknown as DepthSnapshotFrame;
        const stream = `depth@${f.s}`;
        if (!this.depthSeq.has(stream)) return;
        this.depthSeq.set(stream, f.seq);
        this.emit(stream, { kind: 'snapshot', frame: f } satisfies DepthEvent);
        return;
      }
      case 'depthUpdate': {
        const f = frame as unknown as DepthUpdateFrame;
        const stream = `depth@${f.s}`;
        const last = this.depthSeq.get(stream);
        if (last === undefined || last === null) return; // no snapshot yet: nothing to apply this to
        if (f.seq <= last) return; // already covered
        if (f.seq !== last + 1) {
          // A frame is missing. Section 6.2: unsubscribe, then subscribe, which makes the server send a snapshot.
          this.depthSeq.set(stream, null);
          this.sendIfOpen({ method: 'UNSUBSCRIBE', params: [stream] });
          this.sendIfOpen({ method: 'SUBSCRIBE', params: [stream] });
          this.emit(stream, { kind: 'resync' } satisfies DepthEvent);
          return;
        }
        this.depthSeq.set(stream, f.seq);
        this.emit(stream, { kind: 'update', frame: f } satisfies DepthEvent);
        return;
      }
      case 'trade': this.emit(`trade@${String(frame.s)}`, frame); return;
      case 'ticker': this.emit(`ticker@${String(frame.market)}`, frame); return;
      case 'kline': this.emit(`kline_${String(frame.i)}@${String(frame.s)}`, frame); return;
      case 'orderUpdate':
      case 'balanceUpdate': this.emit('user', frame); return;
      case 'authenticated':
        this.authenticated = true;
        if (this.handlers.has('user')) this.sendIfOpen({ method: 'SUBSCRIBE', params: ['user'] });
        return;
      case 'error': {
        const code = (frame as unknown as WsErrorFrame).code;
        if (code === 'TOKEN_EXPIRED' || code === 'INVALID_TOKEN') this.options.onAuthError?.(code);
        else if (code === 'RESYNC_FAILED') this.resubscribeDepthStreams();
        return;
      }
      default:
        return;
    }
  }

  /** The server gave up resyncing a depth stream; ask again for every depth stream we hold. */
  private resubscribeDepthStreams(): void {
    for (const stream of this.handlers.keys()) {
      if (!DEPTH.test(stream)) continue;
      this.depthSeq.set(stream, null);
      this.sendIfOpen({ method: 'SUBSCRIBE', params: [stream] });
    }
  }

  get isAuthenticated(): boolean { return this.authenticated; }
}
