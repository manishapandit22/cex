import { describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError } from './api';

type Call = { url: string; init: RequestInit };

/** A fetch that answers from a script, in order, and records what it was asked. */
function scripted(responses: Array<Response | Error>): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (next === undefined) throw new Error(`Unexpected request to ${url}`);
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const header = (call: Call, name: string): string | undefined => (call.init.headers as Record<string, string>)[name];
const make = (responses: Array<Response | Error>, onSessionLost = vi.fn()) => {
  const { fetchFn, calls } = scripted(responses);
  const client = new ApiClient({ baseUrl: 'http://gw', fetchFn, readCookie: (name) => (name === 'csrfToken' ? 'csrf-1' : undefined), onSessionLost });
  return { client, calls, onSessionLost };
};

describe('ApiClient', () => {
  it('sends the in-memory token and builds the URL with only the query values that are set', async () => {
    const { client, calls } = make([json(200, { orders: [], nextCursor: null })]);
    client.setAccessToken('tok');
    await client.orderHistory({ market: 'SOL_USDT', cursor: undefined, limit: 20 });
    expect(calls[0]!.url).toBe('http://gw/api/v1/orders/history?market=SOL_USDT&limit=20');
    expect(header(calls[0]!, 'authorization')).toBe('Bearer tok');
    expect(calls[0]!.init.credentials).toBe('include');
  });

  it('on 401 refreshes once with the CSRF header, then retries with the new token', async () => {
    const { client, calls } = make([
      json(401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required.', details: {} } }),
      json(200, { accessToken: 'new-token' }),
      json(200, { balances: [{ asset: 'USDT', available: '1', locked: '0' }] }),
    ]);
    client.setAccessToken('old-token');
    const result = await client.balances();
    expect(result.balances).toHaveLength(1);
    expect(calls.map((c) => c.url.replace('http://gw/api/v1', ''))).toEqual(['/balances', '/auth/refresh', '/balances']);
    expect(header(calls[1]!, 'x-csrf-token')).toBe('csrf-1');
    expect(header(calls[1]!, 'authorization')).toBeUndefined();
    expect(header(calls[2]!, 'authorization')).toBe('Bearer new-token');
    expect(client.getAccessToken()).toBe('new-token');
  });

  it('shares one refresh between calls that fail together', async () => {
    const unauthorized = () => json(401, { error: { code: 'UNAUTHORIZED', message: 'x', details: {} } });
    const { client, calls } = make([unauthorized(), unauthorized(), json(200, { accessToken: 'fresh' }), json(200, { balances: [] }), json(200, { orders: [] })]);
    client.setAccessToken('old');
    await Promise.all([client.balances(), client.openOrders()]);
    expect(calls.filter((c) => c.url.endsWith('/auth/refresh'))).toHaveLength(1);
  });

  it('ends the session when the refresh fails, and does not retry forever', async () => {
    const { client, calls, onSessionLost } = make([
      json(401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required.', details: {} } }),
      json(401, { error: { code: 'INVALID_REFRESH_TOKEN', message: 'Authentication required.', details: {} } }),
    ]);
    client.setAccessToken('old');
    await expect(client.balances()).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
    expect(calls).toHaveLength(2);
    expect(onSessionLost).toHaveBeenCalledTimes(1);
    expect(client.getAccessToken()).toBeNull();
  });

  it('treats a network failure during refresh as a lost session', async () => {
    const { client, onSessionLost } = make([json(401, { error: { code: 'UNAUTHORIZED', message: 'x', details: {} } }), new TypeError('network down')]);
    await expect(client.balances()).rejects.toBeInstanceOf(ApiError);
    expect(onSessionLost).toHaveBeenCalled();
  });

  it('does not refresh on a 401 from sign-in: wrong credentials are an answer', async () => {
    const { client, calls, onSessionLost } = make([json(401, { error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.', details: {} } })]);
    await expect(client.signIn('a@b.co', 'wrong-password')).rejects.toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' });
    expect(calls).toHaveLength(1);
    expect(onSessionLost).not.toHaveBeenCalled();
  });

  it('stores the token from sign-in and sends it afterwards', async () => {
    const { client, calls } = make([json(200, { accessToken: 'signed-in' }), json(200, { balances: [] })]);
    await client.signIn('a@b.co', 'correct-horse-battery');
    await client.balances();
    expect(header(calls[1]!, 'authorization')).toBe('Bearer signed-in');
  });

  it('surfaces the error body: code, message and details', async () => {
    const { client } = make([json(422, { error: { code: 'INVALID_TICK', message: 'Price is not a multiple of the market tick size.', details: { orderId: 'o1' } } })]);
    client.setAccessToken('t');
    const error = await client.placeOrder({ market: 'SOL_USDT', side: 'BUY' as never, type: 'LIMIT' as never, price: '1', quantity: '1' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 422, code: 'INVALID_TICK', message: 'Price is not a multiple of the market tick size.', details: { orderId: 'o1' } });
  });

  it('copes with an error that has no JSON body, and with 204', async () => {
    const { client } = make([new Response('<html>bad gateway</html>', { status: 502 }), new Response(null, { status: 204 })]);
    await expect(client.balances()).rejects.toMatchObject({ status: 502, code: 'HTTP_ERROR' });
    await expect(client.request('/auth/signout', { method: 'POST', auth: false })).resolves.toBeUndefined();
  });

  it('sign-out clears the token even if the request fails', async () => {
    const { client } = make([new TypeError('offline')]);
    client.setAccessToken('t');
    await expect(client.signOut()).rejects.toBeInstanceOf(TypeError);
    expect(client.getAccessToken()).toBeNull();
  });

  it('puts the order body as JSON with a content type', async () => {
    const { client, calls } = make([json(201, { orderId: 'o', status: 'OPEN' })]);
    client.setAccessToken('t');
    await client.placeOrder({ market: 'SOL_USDT', side: 'BUY' as never, type: 'LIMIT' as never, price: '100', quantity: '2', clientOrderId: 'c1' });
    expect(header(calls[0]!, 'content-type')).toBe('application/json');
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ price: '100', clientOrderId: 'c1' });
  });
});
