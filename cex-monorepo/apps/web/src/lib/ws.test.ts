import { describe, expect, it, vi } from 'vitest';
import { WsClient, type DepthEvent, type SocketLike, type WsStatus } from './ws';

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  closedWith: number | undefined;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(code?: number): void { this.closedWith = code; this.readyState = 3; }
  // test controls
  open(): void { this.readyState = 1; this.onopen?.(); }
  serverSends(frame: unknown): void { this.onmessage?.({ data: JSON.stringify(frame) }); }
  serverCloses(): void { this.readyState = 3; this.onclose?.(); }
}

function setup(options: { token?: string | null; random?: () => number } = {}) {
  const sockets: FakeSocket[] = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const statuses: WsStatus[] = [];
  let clock = 1_000;
  const client = new WsClient({
    url: 'ws://x/ws',
    createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    getToken: () => (options.token === undefined ? 'tok' : options.token),
    random: options.random ?? (() => 1),
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (h) => { (h as { cleared: boolean }).cleared = true; },
    now: () => clock,
    onStatusChange: (s) => statuses.push(s),
  });
  const fireTimer = (): void => { const t = timers.find((x) => !x.cleared)!; t.cleared = true; t.fn(); };
  return { client, sockets, timers, statuses, fireTimer, advance: (ms: number) => { clock += ms; } };
}

const snapshot = (seq: number, s = 'SOL_USDT') => ({ e: 'depthSnapshot', seq, s, b: [['100', '1']], a: [['101', '1']] });
const update = (seq: number, s = 'SOL_USDT') => ({ e: 'depthUpdate', seq, s, b: [['100', String(seq)]], a: [] });

describe('connection and status', () => {
  it('goes connecting, then open, and reports each change once', () => {
    const { client, sockets, statuses } = setup();
    client.connect();
    client.connect(); // a second call must not open a second socket
    expect(sockets).toHaveLength(1);
    sockets[0]!.open();
    expect(statuses).toEqual(['connecting', 'open']);
  });

  it('close() is final: no reconnect, and the socket is closed cleanly', () => {
    const { client, sockets, timers, statuses } = setup();
    client.connect();
    sockets[0]!.open();
    client.close();
    expect(sockets[0]!.closedWith).toBe(1000);
    expect(statuses.at(-1)).toBe('closed');
    expect(timers).toHaveLength(0);
  });
});

describe('reconnect', () => {
  it('backs off exponentially with jitter, capped, and resets after a successful open', () => {
    const { client, sockets, timers, fireTimer, statuses } = setup({ random: () => 1 });
    client.connect();
    for (let i = 0; i < 8; i += 1) {
      sockets.at(-1)!.serverCloses();
      fireTimer();
    }
    expect(timers.map((t) => t.ms)).toEqual([500, 1000, 2000, 4000, 8000, 15000, 15000, 15000]);
    expect(statuses.at(-1)).toBe('reconnecting');
    sockets.at(-1)!.open();
    sockets.at(-1)!.serverCloses();
    expect(timers.at(-1)!.ms).toBe(500); // attempt counter was reset by the successful open
  });

  it('uses the random draw as jitter, between 0 and the cap', () => {
    const draws = [0, 0.5, 0.999];
    const { client, sockets, timers, fireTimer } = setup({ random: () => draws.shift() ?? 0 });
    client.connect();
    for (let i = 0; i < 3; i += 1) { sockets.at(-1)!.serverCloses(); fireTimer(); }
    expect(timers.map((t) => t.ms)).toEqual([0, 500, 1998]);
  });

  it('resubscribes every stream after the server comes back', () => {
    const { client, sockets, fireTimer } = setup();
    client.connect();
    sockets[0]!.open();
    client.subscribe('depth@SOL_USDT', () => undefined);
    client.subscribe('trade@SOL_USDT', () => undefined);
    sockets[0]!.serverCloses();
    fireTimer();
    sockets[1]!.open();
    expect(sockets[1]!.sent).toEqual([{ method: 'SUBSCRIBE', params: ['depth@SOL_USDT', 'trade@SOL_USDT'] }]);
  });

  it('keeps messages sent while offline and delivers them in order once connected', () => {
    const { client, sockets } = setup();
    client.connect();
    client.sendMessage({ method: 'PING' });
    client.sendMessage({ method: 'PING', n: 2 });
    expect(sockets[0]!.sent).toEqual([]);
    sockets[0]!.open();
    expect(sockets[0]!.sent).toEqual([{ method: 'PING' }, { method: 'PING', n: 2 }]);
  });

  it('does not send subscriptions twice when they were made before the socket opened', () => {
    const { client, sockets } = setup();
    client.connect();
    client.subscribe('trade@SOL_USDT', () => undefined);
    sockets[0]!.open();
    expect(sockets[0]!.sent).toEqual([{ method: 'SUBSCRIBE', params: ['trade@SOL_USDT'] }]);
  });
});

describe('subscriptions', () => {
  it('subscribes on first handler and unsubscribes on last, routing frames by stream', () => {
    const { client, sockets } = setup();
    client.connect();
    sockets[0]!.open();
    const a = vi.fn();
    const b = vi.fn();
    const offA = client.subscribe('trade@SOL_USDT', a);
    const offB = client.subscribe('trade@SOL_USDT', b);
    client.subscribe('ticker@SOL_USDT', vi.fn());
    expect(sockets[0]!.sent).toEqual([{ method: 'SUBSCRIBE', params: ['trade@SOL_USDT'] }, { method: 'SUBSCRIBE', params: ['ticker@SOL_USDT'] }]);

    const trade = { e: 'trade', s: 'SOL_USDT', p: '1', q: '2', t: 3, m: false };
    sockets[0]!.serverSends(trade);
    sockets[0]!.serverSends({ ...trade, s: 'ETH_USDT' }); // another market: nobody asked
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledWith(trade);

    offA();
    expect(sockets[0]!.sent).toHaveLength(2); // still one handler left
    offB();
    expect(sockets[0]!.sent.at(-1)).toEqual({ method: 'UNSUBSCRIBE', params: ['trade@SOL_USDT'] });
    sockets[0]!.serverSends(trade);
    expect(a).toHaveBeenCalledTimes(1);
  });

  it('routes klines by interval and market, and ignores junk', () => {
    const { client, sockets } = setup();
    client.connect();
    sockets[0]!.open();
    const handler = vi.fn();
    client.subscribe('kline_15m@SOL_USDT', handler);
    sockets[0]!.serverSends({ e: 'kline', s: 'SOL_USDT', i: '1m', t: 1 });
    sockets[0]!.serverSends({ e: 'kline', s: 'SOL_USDT', i: '15m', t: 2 });
    sockets[0]!.onmessage?.({ data: 'not json' });
    sockets[0]!.onmessage?.({ data: new ArrayBuffer(2) });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('private stream', () => {
  it('authenticates first and subscribes to user only after the server accepts the token', () => {
    const { client, sockets } = setup({ token: 'jwt-1' });
    client.connect();
    client.subscribe('user', () => undefined);
    sockets[0]!.open();
    expect(sockets[0]!.sent).toEqual([{ method: 'AUTH', token: 'jwt-1' }]);
    sockets[0]!.serverSends({ e: 'authenticated' });
    expect(sockets[0]!.sent.at(-1)).toEqual({ method: 'SUBSCRIBE', params: ['user'] });
  });

  it('delivers order and balance frames to the user handler', () => {
    const { client, sockets } = setup();
    client.connect();
    sockets[0]!.open();
    const handler = vi.fn();
    client.subscribe('user', handler);
    sockets[0]!.serverSends({ e: 'orderUpdate', orderId: 'o', status: 'OPEN' });
    sockets[0]!.serverSends({ e: 'balanceUpdate', asset: 'USDT', available: '1', locked: '0' });
    expect(handler.mock.calls.map(([f]) => (f as { e: string }).e)).toEqual(['orderUpdate', 'balanceUpdate']);
  });

  it('asks the app to refresh the token when the server says it expired, and reauth() sends the new one', () => {
    let token = 'old';
    const sockets: FakeSocket[] = [];
    const onAuthError = vi.fn();
    const client = new WsClient({ url: 'ws://x', createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; }, getToken: () => token, onAuthError });
    client.connect();
    sockets[0]!.open();
    client.subscribe('user', () => undefined);
    sockets[0]!.serverSends({ e: 'error', code: 'TOKEN_EXPIRED', message: 'x' });
    expect(onAuthError).toHaveBeenCalledWith('TOKEN_EXPIRED');
    token = 'new';
    client.reauth();
    expect(sockets[0]!.sent.at(-1)).toEqual({ method: 'AUTH', token: 'new' });
  });
});

describe('depth sync', () => {
  function depth() {
    const ctx = setup();
    ctx.client.connect();
    ctx.sockets[0]!.open();
    const events: DepthEvent[] = [];
    ctx.client.subscribe('depth@SOL_USDT', (event) => events.push(event));
    return { ...ctx, events, socket: ctx.sockets[0]! };
  }

  it('passes the snapshot and then updates that continue it, and drops repeats', () => {
    const { events, socket } = depth();
    socket.serverSends(snapshot(10));
    socket.serverSends(update(11));
    socket.serverSends(update(11));
    socket.serverSends(update(10));
    socket.serverSends(update(12));
    expect(events.map((e) => (e.kind === 'resync' ? 'resync' : `${e.kind}:${e.frame.seq}`))).toEqual(['snapshot:10', 'update:11', 'update:12']);
  });

  it('ignores updates that arrive before any snapshot', () => {
    const { events, socket } = depth();
    socket.serverSends(update(5));
    expect(events).toEqual([]);
  });

  it('on a sequence gap unsubscribes and resubscribes, drops updates until the new snapshot, then continues', () => {
    const { events, socket } = depth();
    socket.serverSends(snapshot(10));
    socket.serverSends(update(11));
    socket.serverSends(update(13)); // 12 is missing
    expect(events.at(-1)).toEqual({ kind: 'resync' });
    expect(socket.sent.slice(-2)).toEqual([{ method: 'UNSUBSCRIBE', params: ['depth@SOL_USDT'] }, { method: 'SUBSCRIBE', params: ['depth@SOL_USDT'] }]);
    socket.serverSends(update(14)); // still waiting for the snapshot
    expect(events.filter((e) => e.kind === 'update')).toHaveLength(1);
    socket.serverSends(snapshot(14));
    socket.serverSends(update(15));
    expect(events.at(-1)).toMatchObject({ kind: 'update', frame: { seq: 15 } });
  });

  it('starts over from the new snapshot after a reconnect', () => {
    const { client, sockets, fireTimer } = setup();
    client.connect();
    sockets[0]!.open();
    const events: DepthEvent[] = [];
    client.subscribe('depth@SOL_USDT', (e) => events.push(e));
    sockets[0]!.serverSends(snapshot(100));
    sockets[0]!.serverCloses();
    fireTimer();
    sockets[1]!.open();
    sockets[1]!.serverSends(update(101)); // stale relative to nothing: no snapshot on this connection yet
    sockets[1]!.serverSends(snapshot(7));
    sockets[1]!.serverSends(update(8));
    expect(events.map((e) => (e.kind === 'resync' ? 'resync' : `${e.kind}:${e.frame.seq}`))).toEqual(['snapshot:100', 'snapshot:7', 'update:8']);
  });

  it('asks again when the server gives up resyncing', () => {
    const { socket } = depth();
    socket.serverSends(snapshot(10));
    socket.serverSends({ e: 'error', code: 'RESYNC_FAILED', message: 'x' });
    expect(socket.sent.at(-1)).toEqual({ method: 'SUBSCRIBE', params: ['depth@SOL_USDT'] });
  });
});

describe('stale detection', () => {
  it('is stale only when open and silent for longer than the threshold', () => {
    const { client, sockets, advance } = setup();
    expect(client.isStale()).toBe(false);
    client.connect();
    sockets[0]!.open();
    advance(9_000);
    expect(client.isStale()).toBe(false);
    advance(2_000);
    expect(client.isStale()).toBe(true);
    sockets[0]!.serverSends({ e: 'pong' });
    expect(client.isStale()).toBe(false);
  });
});
