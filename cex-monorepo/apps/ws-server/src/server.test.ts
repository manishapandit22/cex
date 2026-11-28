import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createSigner } from 'fast-jwt'; // what @fastify/jwt signs with in the gateway
import WebSocket from 'ws';
import { CHAN } from '@cex/types';
import { Hub } from './hub.js';
import { startWsServer, type RunningServer } from './server.js';
import { verifyAccessToken } from './token.js';

const SECRET = 'test-secret-test-secret-test-secret';

describe('verifyAccessToken', () => {
  const sign = createSigner({ key: SECRET, expiresIn: 60_000 });
  const b64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

  it('accepts a token signed the way the gateway signs it', () => {
    const claims = verifyAccessToken(sign({ sub: 'user-1', role: 'ADMIN' }), SECRET);
    expect(claims).toMatchObject({ sub: 'user-1', role: 'ADMIN' });
    expect(claims?.exp).toBeGreaterThan(Date.now() / 1000);
  });

  it('refuses a wrong secret, a tampered payload, an expired token and garbage', () => {
    const token = sign({ sub: 'user-1', role: 'USER' });
    expect(verifyAccessToken(token, 'another-secret-another-secret-xx')).toBeNull();
    const [h, , s] = token.split('.') as [string, string, string];
    expect(verifyAccessToken(`${h}.${b64({ sub: 'user-2', role: 'ADMIN', exp: 9_999_999_999 })}.${s}`, SECRET)).toBeNull();
    const expired = createSigner({ key: SECRET, expiresIn: 1 })({ sub: 'user-1' });
    expect(verifyAccessToken(expired, SECRET, Date.now() + 5000)).toBeNull();
    for (const junk of ['', 'a.b', 'a.b.c', '....']) expect(verifyAccessToken(junk, SECRET)).toBeNull();
  });

  it('refuses alg none and any algorithm other than HS256', () => {
    const payload = b64({ sub: 'user-1', exp: 9_999_999_999 });
    expect(verifyAccessToken(`${b64({ alg: 'none', typ: 'JWT' })}.${payload}.`, SECRET)).toBeNull();
    const head = b64({ alg: 'HS512', typ: 'JWT' });
    const signature = createHmac('sha512', SECRET).update(`${head}.${payload}`).digest('base64url');
    expect(verifyAccessToken(`${head}.${payload}.${signature}`, SECRET)).toBeNull();
  });
});

describe('WebSocket server', () => {
  let server: RunningServer | undefined;
  const clients: WebSocket[] = [];
  afterEach(async () => {
    for (const client of clients.splice(0)) client.terminate();
    await server?.close();
    server = undefined;
  });

  async function boot() {
    const subscribed = new Set<string>();
    const hub = new Hub(
      { subscribe: (c) => void subscribed.add(c), unsubscribe: (c) => void subscribed.delete(c) },
      { depth: async () => null, ticker: async () => null },
      { verifyToken: (token) => verifyAccessToken(token, SECRET) },
    );
    server = await startWsServer({ port: 0, hub, heartbeatMs: 60_000 });
    const connect = async (path = '/ws'): Promise<WebSocket> => {
      const ws = new WebSocket(`ws://127.0.0.1:${server!.port}${path}`);
      clients.push(ws);
      await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
      return ws;
    };
    return { hub, subscribed, connect };
  }

  const nextMessage = (ws: WebSocket): Promise<Record<string, unknown>> =>
    new Promise((resolve) => ws.once('message', (data) => resolve(JSON.parse(data.toString()) as Record<string, unknown>)));

  it('serves a subscription end to end, without compression', async () => {
    const { hub, subscribed, connect } = await boot();
    const ws = await connect();
    expect(ws.extensions).toBe('');
    const ack = nextMessage(ws);
    ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: ['trade@SOL_USDT'] }));
    expect(await ack).toEqual({ e: 'subscribed', streams: ['trade@SOL_USDT'] });
    expect(subscribed.has(CHAN.trade('SOL_USDT'))).toBe(true);

    const frame = nextMessage(ws);
    hub.onChannelMessage(CHAN.trade('SOL_USDT'), JSON.stringify({ e: 'trade', s: 'SOL_USDT', p: '1', q: '2', t: 3, m: true }));
    expect(await frame).toEqual({ e: 'trade', s: 'SOL_USDT', p: '1', q: '2', t: 3, m: true });
  });

  it('authenticates with a gateway token and delivers only that user\'s private frames', async () => {
    const { hub, connect } = await boot();
    const sign = createSigner({ key: SECRET, expiresIn: 60_000 });
    const a = await connect();
    const b = await connect();
    const frames = (ws: WebSocket): Array<Record<string, unknown>> => {
      const seen: Array<Record<string, unknown>> = [];
      ws.on('message', (data) => seen.push(JSON.parse(data.toString()) as Record<string, unknown>));
      return seen;
    };
    const seenA = frames(a);
    const seenB = frames(b);
    a.send(JSON.stringify({ method: 'AUTH', token: sign({ sub: 'user-a', role: 'USER' }) }));
    b.send(JSON.stringify({ method: 'AUTH', token: sign({ sub: 'user-b', role: 'USER' }) }));
    a.send(JSON.stringify({ method: 'SUBSCRIBE', params: ['user'] }));
    b.send(JSON.stringify({ method: 'SUBSCRIBE', params: ['user'] }));
    await new Promise((resolve) => setTimeout(resolve, 100));

    hub.onChannelMessage(CHAN.user('user-a'), JSON.stringify({ e: 'balanceUpdate', asset: 'USDT', available: '1', locked: '0' }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seenA.some((f) => f.e === 'balanceUpdate')).toBe(true);
    expect(seenB.some((f) => f.e === 'balanceUpdate')).toBe(false);
  });

  it('closes a client that sends binary, refuses other paths, and answers /health and /metrics', async () => {
    const { connect } = await boot();
    const ws = await connect();
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    ws.send(Buffer.from([1, 2, 3]));
    expect(await closed).toBe(1003);
    await expect(connect('/other')).rejects.toBeTruthy();

    const health = await fetch(`http://127.0.0.1:${server!.port}/health`);
    expect(await health.text()).toBe('ok');
    const metrics = await (await fetch(`http://127.0.0.1:${server!.port}/metrics`)).text();
    expect(metrics).toContain('ws_connections');
    expect(metrics).toContain('ws_messages_out_total');
  });

  it('tells clients to go away on graceful shutdown', async () => {
    const { connect } = await boot();
    const ws = await connect();
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    await server!.close();
    server = undefined;
    expect(await closed).toBe(1001);
  });
});
