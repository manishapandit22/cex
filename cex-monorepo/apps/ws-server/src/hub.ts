import type {
  DepthSnapshot, DepthSnapshotFrame, DepthUpdateFrame, TickerFrame, TickerSnapshot, WsErrorCode, WsErrorFrame, WsPongFrame,
} from '@cex/types';
import { Metrics } from './metrics.js';
import { channelFor, parseClientFrame, parseStream, streamName, type Stream } from './protocol.js';
import type { AccessClaims } from './token.js';

/** The part of a WebSocket the hub needs. The real server adapts `ws` to it; tests use a fake. */
export interface Socket {
  send(data: string): void;
  close(code: number, reason?: string): void;
  ping(): void;
  readonly bufferedAmount: number;
}

/** Subscribes the shared Redis connection to a channel. The hub calls it once per channel, not once per socket. */
export interface ChannelSubscriber {
  subscribe(channel: string): void;
  unsubscribe(channel: string): void;
}

export interface SnapshotStore {
  depth(market: string): Promise<DepthSnapshot | null>;
  ticker(market: string): Promise<TickerSnapshot | null>;
}

export interface HubOptions {
  verifyToken: (token: string) => AccessClaims | null;
  /** Section 6.2: 50 subscriptions per connection. */
  maxSubscriptions?: number;
  /** Section 6.2: 20 client messages per second. */
  maxMessagesPerSecond?: number;
  /** Step 6: a socket holding more unsent bytes than this is dropped with 1013. */
  maxBufferedBytes?: number;
  /** Depth frames held while a snapshot is being fetched; beyond this the client is too slow to sync. */
  maxSyncBuffer?: number;
  /** Fetches of a snapshot for one resync before giving up. */
  maxResyncAttempts?: number;
  /** Heartbeat intervals missed before the connection is closed. */
  maxMissedPongs?: number;
  now?: () => number;
  metrics?: Metrics;
}

interface DepthSync {
  phase: 'syncing' | 'live';
  lastSeq: number;
  buffer: DepthUpdateFrame[];
  attempts: number;
  /** Bumped on every (re)sync so a slow fetch from an earlier one is ignored. */
  generation: number;
}

interface Subscription {
  stream: Stream;
  channel: string;
  depth?: DepthSync;
}

export class Connection {
  userId: string | null = null;
  tokenExp: number | null = null;
  readonly subs = new Map<string, Subscription>();
  readonly byChannel = new Map<string, Subscription>();
  missedPongs = 0;
  windowStart = 0;
  windowCount = 0;
  closed = false;

  constructor(readonly id: number, readonly socket: Socket) {}
}

export const CLOSE = { GOING_AWAY: 1001, POLICY: 1008, TRY_AGAIN_LATER: 1013, HEARTBEAT: 4000 } as const;

/**
 * Everything the WebSocket server decides, with no sockets or Redis of its own: who is subscribed to what,
 * which Redis channel each subscription reads, how depth is synchronised, and when a client is dropped.
 */
export class Hub {
  readonly metrics: Metrics;
  private readonly connections = new Set<Connection>();
  private readonly channels = new Map<string, Set<Connection>>();
  private nextId = 1;
  private readonly maxSubscriptions: number;
  private readonly maxMessagesPerSecond: number;
  private readonly maxBufferedBytes: number;
  private readonly maxSyncBuffer: number;
  private readonly maxResyncAttempts: number;
  private readonly maxMissedPongs: number;
  private readonly now: () => number;

  constructor(private readonly subscriber: ChannelSubscriber, private readonly store: SnapshotStore, private readonly options: HubOptions) {
    this.metrics = options.metrics ?? new Metrics();
    this.maxSubscriptions = options.maxSubscriptions ?? 50;
    this.maxMessagesPerSecond = options.maxMessagesPerSecond ?? 20;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 1024 * 1024;
    this.maxSyncBuffer = options.maxSyncBuffer ?? 1000;
    this.maxResyncAttempts = options.maxResyncAttempts ?? 5;
    this.maxMissedPongs = options.maxMissedPongs ?? 2;
    this.now = options.now ?? Date.now;
  }

  get size(): number { return this.connections.size; }

  connect(socket: Socket): Connection {
    const connection = new Connection(this.nextId++, socket);
    this.connections.add(connection);
    this.metrics.connections = this.connections.size;
    return connection;
  }

  disconnect(connection: Connection): void {
    if (!this.connections.delete(connection)) return;
    connection.closed = true;
    for (const subscription of [...connection.subs.values()]) this.drop(connection, subscription);
    this.metrics.connections = this.connections.size;
  }

  /** Closes a connection from the server side and forgets it. */
  private kick(connection: Connection, code: number, reason: string): void {
    if (connection.closed) return;
    this.disconnect(connection);
    connection.socket.close(code, reason);
  }

  // ----- sending -----

  private send(connection: Connection, data: string): void {
    if (connection.closed) return;
    // Step 6: never let one slow reader make the server hold an unbounded queue for it.
    if (connection.socket.bufferedAmount > this.maxBufferedBytes) {
      this.kick(connection, CLOSE.TRY_AGAIN_LATER, 'slow consumer');
      return;
    }
    connection.socket.send(data);
    this.metrics.messagesOut += 1;
  }

  private sendFrame(connection: Connection, frame: object): void {
    this.send(connection, JSON.stringify(frame));
  }

  private error(connection: Connection, code: WsErrorCode, message: string): void {
    const frame: WsErrorFrame = { e: 'error', code, message };
    this.sendFrame(connection, frame);
  }

  // ----- client messages -----

  onMessage(connection: Connection, raw: string): void {
    if (connection.closed) return;
    const now = this.now();
    if (now - connection.windowStart >= 1000) {
      connection.windowStart = now;
      connection.windowCount = 0;
    }
    connection.windowCount += 1;
    if (connection.windowCount > this.maxMessagesPerSecond) {
      this.kick(connection, CLOSE.POLICY, 'rate limit');
      return;
    }

    const frame = parseClientFrame(raw);
    if (!frame) {
      this.error(connection, 'INVALID_MESSAGE', 'Unknown or malformed message.');
      return;
    }
    switch (frame.method) {
      case 'PING': {
        connection.missedPongs = 0;
        const pong: WsPongFrame = { e: 'pong' };
        this.sendFrame(connection, pong);
        break;
      }
      case 'AUTH': this.authenticate(connection, frame.token); break;
      case 'SUBSCRIBE': this.subscribe(connection, frame.params); break;
      case 'UNSUBSCRIBE': this.unsubscribe(connection, frame.params); break;
    }
  }

  onPong(connection: Connection): void {
    connection.missedPongs = 0;
  }

  private authenticate(connection: Connection, token: string): void {
    const claims = this.options.verifyToken(token);
    if (!claims) {
      this.error(connection, 'INVALID_TOKEN', 'Token is invalid or expired.');
      return;
    }
    const previous = connection.userId;
    connection.userId = claims.sub;
    connection.tokenExp = claims.exp;
    // A user stream is bound to the verified id; moving to another account moves the stream with it.
    const userSub = connection.subs.get('user');
    if (userSub && previous !== claims.sub) {
      this.drop(connection, userSub);
      this.add(connection, { kind: 'user' });
    }
    this.sendFrame(connection, { e: 'authenticated' });
  }

  private subscribe(connection: Connection, params: string[]): void {
    const streams: Stream[] = [];
    for (const param of params) {
      const stream = parseStream(param);
      if (!stream) {
        this.error(connection, 'INVALID_STREAM', `Unknown stream: ${param.slice(0, 40)}`);
        return;
      }
      if (stream.kind === 'user' && connection.userId === null) {
        this.error(connection, 'UNAUTHENTICATED', 'AUTH is required for the user stream.');
        return;
      }
      streams.push(stream);
    }
    const fresh = streams.filter((stream, index) => !connection.subs.has(streamName(stream)) && streams.findIndex((s) => streamName(s) === streamName(stream)) === index);
    if (connection.subs.size + fresh.length > this.maxSubscriptions) {
      this.error(connection, 'TOO_MANY_SUBSCRIPTIONS', `At most ${this.maxSubscriptions} subscriptions per connection.`);
      return;
    }
    for (const stream of fresh) this.add(connection, stream);
    this.sendFrame(connection, { e: 'subscribed', streams: streams.map(streamName) });
  }

  private unsubscribe(connection: Connection, params: string[]): void {
    const streams: Stream[] = [];
    for (const param of params) {
      const stream = parseStream(param);
      if (!stream) {
        this.error(connection, 'INVALID_STREAM', `Unknown stream: ${param.slice(0, 40)}`);
        return;
      }
      streams.push(stream);
    }
    for (const stream of streams) {
      const subscription = connection.subs.get(streamName(stream));
      if (subscription) this.drop(connection, subscription);
    }
    this.sendFrame(connection, { e: 'unsubscribed', streams: streams.map(streamName) });
  }

  // ----- subscriptions -----

  private add(connection: Connection, stream: Stream): void {
    const channel = channelFor(stream, connection.userId);
    if (channel === null) return;
    const subscription: Subscription = { stream, channel };
    if (stream.kind === 'depth') subscription.depth = { phase: 'syncing', lastSeq: 0, buffer: [], attempts: 0, generation: 0 };
    connection.subs.set(streamName(stream), subscription);
    connection.byChannel.set(channel, subscription);
    let members = this.channels.get(channel);
    if (!members) {
      members = new Set();
      this.channels.set(channel, members);
    }
    // The channel is joined before anything is read, so no frame can fall between the snapshot and the first delta.
    if (members.size === 0) this.subscriber.subscribe(channel);
    members.add(connection);

    if (stream.kind === 'depth') void this.syncDepth(connection, subscription);
    if (stream.kind === 'ticker') void this.sendCurrentTicker(connection, subscription, stream.market);
  }

  private drop(connection: Connection, subscription: Subscription): void {
    connection.subs.delete(streamName(subscription.stream));
    connection.byChannel.delete(subscription.channel);
    const members = this.channels.get(subscription.channel);
    if (!members) return;
    members.delete(connection);
    if (members.size === 0) {
      this.channels.delete(subscription.channel);
      this.subscriber.unsubscribe(subscription.channel);
    }
  }

  private async sendCurrentTicker(connection: Connection, subscription: Subscription, market: string): Promise<void> {
    try {
      const ticker = await this.store.ticker(market);
      if (ticker && !connection.closed && connection.subs.get(streamName(subscription.stream)) === subscription) {
        const frame: TickerFrame = { e: 'ticker', ...ticker };
        this.sendFrame(connection, frame);
      }
    } catch {
      // The live stream still works; the client just waits for the next ticker.
    }
  }

  // ----- depth -----

  /** Section 6.2: snapshot first, then deltas that continue it; a gap or a stale snapshot starts over. */
  private async syncDepth(connection: Connection, subscription: Subscription): Promise<void> {
    const state = subscription.depth!;
    const market = (subscription.stream as { market: string }).market;
    state.phase = 'syncing';
    state.generation += 1;
    const generation = state.generation;
    const live = (): boolean => !connection.closed && connection.subs.get(streamName(subscription.stream)) === subscription && state.generation === generation;

    for (;;) {
      state.attempts += 1;
      if (state.attempts > this.maxResyncAttempts) {
        if (live()) {
          this.error(connection, 'RESYNC_FAILED', `Could not synchronise depth for ${market}; subscribe again.`);
          this.drop(connection, subscription);
        }
        return;
      }
      let snapshot: DepthSnapshot | null;
      try {
        snapshot = await this.store.depth(market);
      } catch {
        snapshot = null;
        // Treated as "no snapshot yet": an empty book at seq 0, and the first delta (seq 1) follows it.
      }
      if (!live()) return;
      const frame: DepthSnapshotFrame = {
        e: 'depthSnapshot', seq: snapshot?.seq ?? 0, s: market, b: snapshot?.bids ?? [], a: snapshot?.asks ?? [],
      };
      this.sendFrame(connection, frame);
      if (connection.closed) return;
      state.lastSeq = frame.seq;

      // Deltas that arrived while the snapshot was in flight: skip what it already contains, then they must continue it.
      const waiting = state.buffer.sort((a, b) => a.seq - b.seq);
      state.buffer = [];
      let gap = false;
      for (const delta of waiting) {
        if (delta.seq <= state.lastSeq) continue;
        if (delta.seq !== state.lastSeq + 1) { gap = true; break; }
        this.sendFrame(connection, delta);
        state.lastSeq = delta.seq;
      }
      if (connection.closed) return;
      if (!gap) {
        state.phase = 'live';
        state.attempts = 0;
        return;
      }
      // The snapshot was older than the stream; read a newer one. The frames that exposed the gap are kept, so a
      // snapshot that is still behind fails the same check again and, after maxResyncAttempts, the client is told.
      state.buffer = [...waiting, ...state.buffer];
    }
  }

  private onDepthFrame(connection: Connection, subscription: Subscription, frame: DepthUpdateFrame): void {
    const state = subscription.depth!;
    if (state.phase === 'syncing') {
      if (state.buffer.length >= this.maxSyncBuffer) this.kick(connection, CLOSE.TRY_AGAIN_LATER, 'slow consumer');
      else state.buffer.push(frame);
      return;
    }
    if (frame.seq <= state.lastSeq) return; // already covered by the snapshot or a repeat
    if (frame.seq === state.lastSeq + 1) {
      this.sendFrame(connection, frame);
      state.lastSeq = frame.seq;
      return;
    }
    // A frame is missing: do not forward past the hole. Resend a snapshot and continue from it.
    state.buffer = [frame];
    state.attempts = 0;
    void this.syncDepth(connection, subscription);
  }

  // ----- Redis messages -----

  /** A message from Redis. Frames are forwarded verbatim; depth is parsed because its seq decides what is sent. */
  onChannelMessage(channel: string, payload: string): void {
    const members = this.channels.get(channel);
    if (!members) return;
    let depth: DepthUpdateFrame | null | undefined;
    for (const connection of [...members]) {
      const subscription = connection.byChannel.get(channel);
      if (!subscription || connection.closed) continue;
      if (subscription.depth) {
        if (depth === undefined) {
          try {
            depth = JSON.parse(payload) as DepthUpdateFrame;
          } catch {
            depth = null;
          }
        }
        if (depth) this.onDepthFrame(connection, subscription, depth);
      } else {
        this.send(connection, payload);
      }
    }
  }

  // ----- heartbeat -----

  /** Call every 20 s: pings everyone, closes connections that missed too many pongs, ends expired user streams. */
  heartbeat(): void {
    const nowSeconds = this.now() / 1000;
    for (const connection of [...this.connections]) {
      if (connection.missedPongs >= this.maxMissedPongs) {
        this.kick(connection, CLOSE.HEARTBEAT, 'heartbeat timeout');
        continue;
      }
      if (connection.tokenExp !== null && nowSeconds >= connection.tokenExp) {
        const userSub = connection.subs.get('user');
        if (userSub) this.drop(connection, userSub);
        connection.userId = null;
        connection.tokenExp = null;
        this.error(connection, 'TOKEN_EXPIRED', 'Access token expired; AUTH again.');
      }
      connection.missedPongs += 1;
      connection.socket.ping();
    }
  }

  /** Graceful shutdown: tell every client to reconnect elsewhere. */
  closeAll(): void {
    for (const connection of [...this.connections]) this.kick(connection, CLOSE.GOING_AWAY, 'server shutting down');
  }
}
