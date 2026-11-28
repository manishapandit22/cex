import { CHAN, KLINE_INTERVALS, type KlineInterval } from '@cex/types';

export type Stream =
  | { kind: 'depth' | 'trade' | 'ticker'; market: string }
  | { kind: 'kline'; market: string; interval: KlineInterval }
  | { kind: 'user' };

export type ClientFrame =
  | { method: 'SUBSCRIBE' | 'UNSUBSCRIBE'; params: string[] }
  | { method: 'AUTH'; token: string }
  | { method: 'PING' };

const MARKET = /^[A-Z0-9]{2,12}_[A-Z0-9]{2,12}$/;
/** Streams per SUBSCRIBE message; the per-connection cap is separate. */
export const MAX_PARAMS = 20;

/** `depth@SOL_USDT`, `trade@…`, `ticker@…`, `kline_15m@…`, `user`. Anything else, including `user@…`, is refused. */
export function parseStream(text: string): Stream | null {
  if (text === 'user') return { kind: 'user' };
  const at = text.indexOf('@');
  if (at === -1) return null;
  const name = text.slice(0, at);
  const market = text.slice(at + 1);
  if (!MARKET.test(market)) return null;
  if (name === 'depth' || name === 'trade' || name === 'ticker') return { kind: name, market };
  if (name.startsWith('kline_')) {
    const interval = name.slice('kline_'.length);
    if (Object.hasOwn(KLINE_INTERVALS, interval)) return { kind: 'kline', market, interval: interval as KlineInterval };
  }
  return null;
}

/** The name a client uses for the stream, so a subscription is stored under one spelling. */
export function streamName(stream: Stream): string {
  switch (stream.kind) {
    case 'user': return 'user';
    case 'kline': return `kline_${stream.interval}@${stream.market}`;
    default: return `${stream.kind}@${stream.market}`;
  }
}

/** The Redis channel behind a stream. A user stream's channel comes from the verified token, never from the client. */
export function channelFor(stream: Stream, userId: string | null): string | null {
  switch (stream.kind) {
    case 'depth': return CHAN.depth(stream.market);
    case 'trade': return CHAN.trade(stream.market);
    case 'ticker': return CHAN.ticker(stream.market);
    case 'kline': return CHAN.kline(stream.interval, stream.market);
    case 'user': return userId === null ? null : CHAN.user(userId);
  }
}

export function parseClientFrame(raw: string): ClientFrame | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const frame = body as Record<string, unknown>;
  switch (frame.method) {
    case 'PING': return { method: 'PING' };
    case 'AUTH': return typeof frame.token === 'string' && frame.token.length > 0 && frame.token.length <= 4096 ? { method: 'AUTH', token: frame.token } : null;
    case 'SUBSCRIBE':
    case 'UNSUBSCRIBE': {
      const params = frame.params;
      if (!Array.isArray(params) || params.length === 0 || params.length > MAX_PARAMS) return null;
      if (!params.every((entry): entry is string => typeof entry === 'string' && entry.length <= 64)) return null;
      return { method: frame.method, params };
    }
    default: return null;
  }
}
