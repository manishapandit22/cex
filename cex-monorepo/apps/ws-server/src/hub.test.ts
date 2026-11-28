import { describe, expect, it } from 'vitest';
import { CHAN, type DepthSnapshot, type DepthUpdateFrame, type TickerSnapshot } from '@cex/types';
import { Hub, type ChannelSubscriber, type Connection, type HubOptions, type SnapshotStore, type Socket } from './hub.js';
import type { AccessClaims } from './token.js';

class FakeSocket implements Socket {
  sent: Array<Record<string, unknown>> = [];
  raw: string[] = [];
  closed: { code: number; reason?: string | undefined } | null = null;
  pings = 0;
  bufferedAmount = 0;
  send(data: string): void { this.raw.push(data); this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(code: number, reason?: string): void { this.closed = { code, reason }; }
  ping(): void { this.pings += 1; }
  of(type: string): Array<Record<string, unknown>> { return this.sent.filter((frame) => frame.e === type); }
}

class FakeSubscriber implements ChannelSubscriber {
  active = new Set<string>();
  calls: string[] = [];
  subscribe(channel: string): void { this.active.add(channel); this.calls.push(`+${channel}`); }
  unsubscribe(channel: string): void { this.active.delete(channel); this.calls.push(`-${channel}`); }
}

class FakeStore implements SnapshotStore {
  depths: Array<DepthSnapshot | null | Promise<DepthSnapshot | null>> = [];
  tickers = new Map<string, TickerSnapshot>();
  depthCalls = 0;
  async depth(): Promise<DepthSnapshot | null> {
    this.depthCalls += 1;
    const next = this.depths.length > 1 ? this.depths.shift()! : this.depths[0] ?? null;
    return next;
  }
  async ticker(market: string): Promise<TickerSnapshot | null> { return this.tickers.get(market) ?? null; }
}

const M = 'SOL_USDT';
const tokens: Record<string, AccessClaims> = {
  'token-a': { sub: 'user-a', role: 'USER', exp: null },
  'token-b': { sub: 'user-b', role: 'USER', exp: null },
  'token-soon': { sub: 'user-c', role: 'USER', exp: 1_000 },
};

function setup(options: Partial<HubOptions> = {}, store = new FakeStore()) {
  const subscriber = new FakeSubscriber();
  let now = 0;
  const hub = new Hub(subscriber, store, { verifyToken: (token) => tokens[token] ?? null, now: () => now, ...options });
  const client = (): { socket: FakeSocket; conn: Connection; send: (frame: unknown) => void } => {
    const socket = new FakeSocket();
    const conn = hub.connect(socket);
    return { socket, conn, send: (frame) => hub.onMessage(conn, typeof frame === 'string' ? frame : JSON.stringify(frame)) };
  };
  return { hub, subscriber, store, client, advance: (ms: number) => { now += ms; } };
}

const snapshot = (seq: number, bids: [string, string][] = [], asks: [string, string][] = []): DepthSnapshot => ({ market: M, seq, bids, asks });
const delta = (seq: number, b: [string, string][] = [], a: [string, string][] = []): string =>
  JSON.stringify({ e: 'depthUpdate', seq, s: M, b, a } satisfies DepthUpdateFrame);
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('subscribe and unsubscribe', () => {
  it('forwards frames verbatim to subscribers of that stream only, and joins each channel once', () => {
    const { hub, subscriber, client } = setup();
    const a = client();
    const b = client();
    a.send({ method: 'SUBSCRIBE', params: [`trade@${M}`] });
    b.send({ method: 'SUBSCRIBE', params: [`trade@${M}`, `kline_15m@${M}`] });
    expect(subscriber.calls).toEqual([`+${CHAN.trade(M)}`, `+${CHAN.kline('15m', M)}`]);
    expect(a.socket.of('subscribed')[0]).toMatchObject({ streams: [`trade@${M}`] });

    const payload = JSON.stringify({ e: 'trade', s: M, p: '1', q: '2', t: 3, m: false });
    hub.onChannelMessage(CHAN.trade(M), payload);
    hub.onChannelMessage(CHAN.kline('15m', M), '{"e":"kline"}');
    expect(a.socket.raw.filter((r) => r === payload)).toHaveLength(1);
    expect(a.socket.raw).not.toContain('{"e":"kline"}');
    expect(b.socket.raw).toContain('{"e":"kline"}');
  });

  it('stops delivering after UNSUBSCRIBE and leaves the channel when the last socket goes', () => {
    const { hub, subscriber, client } = setup();
    const a = client();
    const b = client();
    a.send({ method: 'SUBSCRIBE', params: [`ticker@${M}`] });
    b.send({ method: 'SUBSCRIBE', params: [`ticker@${M}`] });
    a.send({ method: 'UNSUBSCRIBE', params: [`ticker@${M}`] });
    expect(subscriber.active.has(CHAN.ticker(M))).toBe(true);
    hub.onChannelMessage(CHAN.ticker(M), '{"e":"ticker"}');
    expect(a.socket.raw).not.toContain('{"e":"ticker"}');
    expect(b.socket.raw).toContain('{"e":"ticker"}');
    hub.disconnect(b.conn);
    expect(subscriber.active.size).toBe(0);
    expect(hub.size).toBe(1);
  });

  it('sends the current ticker on subscribe', async () => {
    const store = new FakeStore();
    store.tickers.set(M, { market: M, last: '5', open24h: '4', high24h: '6', low24h: '3', volume24h: '9', ts: 1 });
    const { client } = setup({}, store);
    const a = client();
    a.send({ method: 'SUBSCRIBE', params: [`ticker@${M}`] });
    await flush();
    expect(a.socket.of('ticker')[0]).toMatchObject({ last: '5', volume24h: '9' });
  });

  it('rejects unknown streams, bad JSON and unknown methods with an error frame, changing nothing', () => {
    const { subscriber, client } = setup();
    const a = client();
    a.send({ method: 'SUBSCRIBE', params: [`trade@${M}`, 'bogus@SOL_USDT'] });
    a.send('not json');
    a.send({ method: 'DROP TABLE' });
    a.send({ method: 'SUBSCRIBE', params: [] });
    a.send({ method: 'SUBSCRIBE', params: ['user@user-b'] });
    a.send({ method: 'SUBSCRIBE', params: ['kline_7m@SOL_USDT'] });
    expect(a.socket.of('error').map((frame) => frame.code)).toEqual([
      'INVALID_STREAM', 'INVALID_MESSAGE', 'INVALID_MESSAGE', 'INVALID_MESSAGE', 'INVALID_STREAM', 'INVALID_STREAM',
    ]);
    expect(subscriber.calls).toEqual([]);
  });

  it('caps subscriptions per connection at 50', () => {
    const { client } = setup();
    const a = client();
    for (let i = 0; i < 5; i += 1) {
      a.send({ method: 'SUBSCRIBE', params: Array.from({ length: 10 }, (_, n) => `trade@M${i}${n}_USDT`) });
    }
    expect(a.socket.of('subscribed')).toHaveLength(5);
    a.send({ method: 'SUBSCRIBE', params: ['trade@EXTRA_USDT'] });
    expect(a.socket.of('error')[0]).toMatchObject({ code: 'TOO_MANY_SUBSCRIPTIONS' });
    a.send({ method: 'SUBSCRIBE', params: ['trade@M00_USDT'] }); // already held: does not count again
    expect(a.socket.of('subscribed')).toHaveLength(6);
  });
});

describe('private stream isolation', () => {
  it('needs AUTH first, and an invalid token does not authenticate', () => {
    const { client } = setup();
    const a = client();
    a.send({ method: 'SUBSCRIBE', params: ['user'] });
    a.send({ method: 'AUTH', token: 'forged' });
    a.send({ method: 'SUBSCRIBE', params: ['user'] });
    expect(a.socket.of('error').map((frame) => frame.code)).toEqual(['UNAUTHENTICATED', 'INVALID_TOKEN', 'UNAUTHENTICATED']);
  });

  it("user A never receives user B's events, whatever either sends", () => {
    const { hub, subscriber, client } = setup();
    const a = client();
    const b = client();
    a.send({ method: 'AUTH', token: 'token-a' });
    b.send({ method: 'AUTH', token: 'token-b' });
    a.send({ method: 'SUBSCRIBE', params: ['user'] });
    b.send({ method: 'SUBSCRIBE', params: ['user'] });
    // B tries every way it can think of to reach A's channel.
    b.send({ method: 'SUBSCRIBE', params: ['user@user-a'] });
    b.send({ method: 'SUBSCRIBE', params: ['user:user-a'] });
    b.send({ method: 'SUBSCRIBE', params: [CHAN.user('user-a')] });
    b.send({ method: 'SUBSCRIBE', params: ['user', 'user-a'] });
    b.send({ userId: 'user-a', method: 'SUBSCRIBE', params: ['user'] });
    expect([...subscriber.active].sort()).toEqual([CHAN.user('user-a'), CHAN.user('user-b')]);

    hub.onChannelMessage(CHAN.user('user-a'), '{"e":"orderUpdate","orderId":"secret-a"}');
    hub.onChannelMessage(CHAN.user('user-b'), '{"e":"balanceUpdate","asset":"B"}');
    expect(a.socket.raw.some((raw) => raw.includes('secret-a'))).toBe(true);
    expect(a.socket.raw.some((raw) => raw.includes('"asset":"B"'))).toBe(false);
    expect(b.socket.raw.some((raw) => raw.includes('secret-a'))).toBe(false);
    expect(b.socket.raw.some((raw) => raw.includes('"asset":"B"'))).toBe(true);
  });

  it('moves the user stream with the account when a connection authenticates as someone else', () => {
    const { hub, client } = setup();
    const a = client();
    a.send({ method: 'AUTH', token: 'token-a' });
    a.send({ method: 'SUBSCRIBE', params: ['user'] });
    a.send({ method: 'AUTH', token: 'token-b' });
    hub.onChannelMessage(CHAN.user('user-a'), '{"e":"orderUpdate","orderId":"old"}');
    hub.onChannelMessage(CHAN.user('user-b'), '{"e":"orderUpdate","orderId":"new"}');
    expect(a.socket.raw.filter((raw) => raw.includes('"old"'))).toHaveLength(0);
    expect(a.socket.raw.filter((raw) => raw.includes('"new"'))).toHaveLength(1);
  });

  it('ends the user stream when the token expires', () => {
    const { hub, subscriber, client, advance } = setup();
    const c = client();
    c.send({ method: 'AUTH', token: 'token-soon' }); // exp = 1000 s
    c.send({ method: 'SUBSCRIBE', params: ['user'] });
    expect(subscriber.active.has(CHAN.user('user-c'))).toBe(true);
    advance(1_001_000);
    hub.heartbeat();
    expect(c.socket.of('error')[0]).toMatchObject({ code: 'TOKEN_EXPIRED' });
    expect(subscriber.active.size).toBe(0);
    c.send({ method: 'SUBSCRIBE', params: ['user'] });
    expect(c.socket.of('error')[1]).toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

describe('depth synchronisation', () => {
  it('sends the snapshot first, then only deltas that continue it', async () => {
    const store = new FakeStore();
    store.depths = [snapshot(10, [['100', '5']], [['101', '4']])];
    const { hub, client } = setup({}, store);
    const a = client();
    a.send({ method: 'SUBSCRIBE', params: [`depth@${M}`] });
    await flush();
    hub.onChannelMessage(CHAN.depth(M), delta(10, [['100', '9']])); // already in the snapshot
    hub.onChannelMessage(CHAN.depth(M), delta(11, [['100', '6']]));
    hub.onChannelMessage(CHAN.depth(M), delta(11, [['100', '6']])); // a repeat
    hub.onChannelMessage(CHAN.depth(M), delta(12, [], [['101', '0']]));
    const depth = a.socket.sent.filter((frame) => frame.e === 'depthSnapshot' || frame.e === 'depthUpdate');
    expect(depth.map((frame) => [frame.e, frame.seq])).toEqual([['depthSnapshot', 10], ['depthUpdate', 11], ['depthUpdate', 12]]);
    expect(depth[0]).toMatchObject({ s: M, b: [['100', '5']], a: [['101', '4']] });
  });

  it('holds deltas that arrive while the snapshot is being fetched, and drops those the snapshot covers', async () => {
    const store = new FakeStore();
    let release!: (value: DepthSnapshot) => void;
    store.depths = [new Promise<DepthSnapshot>((resolve) => { release = resolve; })];
    const { hub, client } = setup({}, store);
    const a = client();
    a.send({ method: 'SUBSCRIBE', params: [`depth@${M}`] });
    hub.onChannelMessage(CHAN.depth(M), delta(5));
    hub.onChannelMessage(CHAN.depth(M), delta(6));
    hub.onChannelMessage(CHAN.depth(M), delta(7));
    expect(a.socket.of('depthUpdate')).toHaveLength(0);
    release(snapshot(5));
    await flush();
    expect(a.socket.sent.filter((f) => f.e === 'depthSnapshot' || f.e === 'depthUpdate').map((f) => [f.e, f.seq])).toEqual([
      ['depthSnapshot', 5], ['depthUpdate', 6], ['depthUpdate', 7],
    ]);
  });

  it('resends a snapshot instead of forwarding past a sequence gap', async () => {
    const store = new FakeStore();
    store.depths = [snapshot(10), snapshot(14, [['100', '1']])];
    const { hub, client } = setup({}, store);
    const a = client();
    a.send({ method: 'SUBSCRIBE', params: [`depth@${M}`] });
    await flush();
    hub.onChannelMessage(CHAN.depth(M), delta(11));
    hub.onChannelMessage(CHAN.depth(M), delta(13)); // 12 never arrived
    await flush();
    hub.onChannelMessage(CHAN.depth(M), delta(15, [['100', '2']]));
    const depth = a.socket.sent.filter((f) => f.e === 'depthSnapshot' || f.e === 'depthUpdate').map((f) => [f.e, f.seq]);
    expect(depth).toEqual([['depthSnapshot', 10], ['depthUpdate', 11], ['depthSnapshot', 14], ['depthUpdate', 15]]);
    expect(a.socket.sent.some((f) => f.e === 'depthUpdate' && f.seq === 13)).toBe(false);
  });

  it('fetches again when the snapshot is older than the stream, then continues', async () => {
    const store = new FakeStore();
    store.depths = [snapshot(3), snapshot(8)];
    const { hub, client } = setup({}, store);
    const a = client();
    let release!: (value: DepthSnapshot) => void;
    store.depths = [new Promise<DepthSnapshot>((resolve) => { release = resolve; }), snapshot(8)];
    a.send({ method: 'SUBSCRIBE', params: [`depth@${M}`] });
    hub.onChannelMessage(CHAN.depth(M), delta(7));
    hub.onChannelMessage(CHAN.depth(M), delta(8));
    release(snapshot(3)); // 7 does not follow 3
    await flush();
    await flush();
    hub.onChannelMessage(CHAN.depth(M), delta(9));
    const depth = a.socket.sent.filter((f) => f.e === 'depthSnapshot' || f.e === 'depthUpdate').map((f) => [f.e, f.seq]);
    expect(depth).toEqual([['depthSnapshot', 3], ['depthSnapshot', 8], ['depthUpdate', 9]]);
  });

  it('treats a missing snapshot as an empty book at seq 0 followed by seq 1', async () => {
    const store = new FakeStore();
    store.depths = [null];
    const { hub, client } = setup({}, store);
    const a = client();
    a.send({ method: 'SUBSCRIBE', params: [`depth@${M}`] });
    await flush();
    hub.onChannelMessage(CHAN.depth(M), delta(1, [['100', '1']]));
    expect(a.socket.sent.filter((f) => f.e === 'depthSnapshot' || f.e === 'depthUpdate').map((f) => [f.e, f.seq])).toEqual([['depthSnapshot', 0], ['depthUpdate', 1]]);
  });

  it('gives up after repeated failed resyncs and tells the client', async () => {
    const store = new FakeStore();
    store.depths = [snapshot(1)];
    const { hub, client } = setup({ maxResyncAttempts: 3 }, store);
    const a = client();
    a.send({ method: 'SUBSCRIBE', params: [`depth@${M}`] });
    await flush();
    // Every resync finds a snapshot far behind the frame that caused it.
    hub.onChannelMessage(CHAN.depth(M), delta(50));
    await flush();
    await flush();
    await flush();
    expect(a.socket.of('error')[0]).toMatchObject({ code: 'RESYNC_FAILED' });
    expect(a.conn.subs.size).toBe(0);
  });

  it('a resubscribe is a no-op, and UNSUBSCRIBE during a fetch discards the snapshot', async () => {
    const store = new FakeStore();
    let release!: (value: DepthSnapshot) => void;
    store.depths = [new Promise<DepthSnapshot>((resolve) => { release = resolve; })];
    const { client } = setup({}, store);
    const a = client();
    a.send({ method: 'SUBSCRIBE', params: [`depth@${M}`] });
    a.send({ method: 'SUBSCRIBE', params: [`depth@${M}`] });
    expect(store.depthCalls).toBe(1);
    a.send({ method: 'UNSUBSCRIBE', params: [`depth@${M}`] });
    release(snapshot(4));
    await flush();
    expect(a.socket.of('depthSnapshot')).toHaveLength(0);
  });
});

describe('protection', () => {
  it('disconnects a slow consumer with 1013 and forgets it', () => {
    const { hub, subscriber, client } = setup({ maxBufferedBytes: 1000 });
    const slow = client();
    const fine = client();
    slow.send({ method: 'SUBSCRIBE', params: [`trade@${M}`] });
    fine.send({ method: 'SUBSCRIBE', params: [`trade@${M}`] });
    slow.socket.bufferedAmount = 5000;
    hub.onChannelMessage(CHAN.trade(M), '{"e":"trade"}');
    expect(slow.socket.closed?.code).toBe(1013);
    expect(fine.socket.raw).toContain('{"e":"trade"}');
    expect(hub.size).toBe(1);
    expect(subscriber.active.has(CHAN.trade(M))).toBe(true); // still wanted by the other client
  });

  it('closes a client that falls too far behind while its depth snapshot is loading', () => {
    const store = new FakeStore();
    store.depths = [new Promise<DepthSnapshot>(() => undefined)];
    const { hub, client } = setup({ maxSyncBuffer: 3 }, store);
    const a = client();
    a.send({ method: 'SUBSCRIBE', params: [`depth@${M}`] });
    for (let seq = 1; seq <= 4; seq += 1) hub.onChannelMessage(CHAN.depth(M), delta(seq));
    expect(a.socket.closed?.code).toBe(1013);
  });

  it('closes a client that sends more than 20 messages in a second, and counts a new second afresh', () => {
    const { client, advance } = setup();
    const a = client();
    for (let i = 0; i < 20; i += 1) a.send({ method: 'PING' });
    expect(a.socket.closed).toBeNull();
    advance(1000);
    for (let i = 0; i < 20; i += 1) a.send({ method: 'PING' });
    expect(a.socket.closed).toBeNull();
    a.send({ method: 'PING' });
    expect(a.socket.closed?.code).toBe(1008);
  });

  it('answers PING with pong', () => {
    const { client } = setup();
    const a = client();
    a.send({ method: 'PING' });
    expect(a.socket.sent).toEqual([{ e: 'pong' }]);
  });

  it('pings every connection, and closes one after two missed pongs', () => {
    const { hub, client } = setup();
    const alive = client();
    const dead = client();
    hub.heartbeat();
    hub.onPong(alive.conn);
    hub.heartbeat();
    expect(dead.socket.closed).toBeNull();
    hub.heartbeat();
    expect(dead.socket.closed?.code).toBe(4000);
    expect(alive.socket.closed).toBeNull();
    expect(alive.socket.pings).toBe(3);
  });

  it('counts connections and messages, and closes everyone on shutdown', () => {
    const { hub, client } = setup();
    const a = client();
    const b = client();
    expect(hub.metrics.connections).toBe(2);
    a.send({ method: 'PING' });
    expect(hub.metrics.messagesOut).toBe(1);
    expect(hub.metrics.render()).toContain('ws_connections 2');
    hub.closeAll();
    expect(a.socket.closed?.code).toBe(1001);
    expect(b.socket.closed?.code).toBe(1001);
    expect(hub.metrics.connections).toBe(0);
  });
});
