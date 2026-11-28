import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { KEY, KLINE_INTERVALS, type DepthSnapshot, type TickerSnapshot } from '@cex/types';
import { AppError } from '../errors/app-error.js';
import type { RouteRegistry } from '../openapi.js';
import {
  depthQuery, depthResponse, klineDto, klinesQuery, publicTradeDto, publicTradesQuery, tickerQuery, tickerResponse,
} from '../schemas/market.js';
import type { MarketConfigCache } from '../services/market-config-cache.js';
import type { TradingRepo } from '../services/trading-repo.js';

export interface MarketRouteDeps { registry: RouteRegistry; repo: TradingRepo; markets: MarketConfigCache; redis: Redis; }

async function readJson<T>(redis: Redis, key: string): Promise<T | null> {
  const raw = await redis.get(key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Public market data (Phase 12 step 7): depth and ticker come from the keys market-data writes; trades and candles from Postgres. */
export function marketRoutes(app: FastifyInstance, { registry, repo, markets, redis }: MarketRouteDeps): void {
  const known = (symbol: string): void => {
    if (!markets.get(symbol)) throw new AppError('MARKET_NOT_FOUND', 404, `Market ${symbol} does not exist.`);
  };

  registry.define(app, {
    method: 'get', path: '/api/v1/depth', summary: 'Order book snapshot', tags: ['market data'], auth: 'public', query: depthQuery,
    responses: { 200: { description: 'Best levels per side, bids high to low and asks low to high. `seq` continues into the depth stream.', schema: depthResponse }, 404: { description: 'Unknown market' } },
  }, async (request) => {
    const { market, limit } = depthQuery.parse(request.query);
    known(market);
    const snapshot = await readJson<DepthSnapshot>(redis, KEY.depth(market));
    // Nothing written yet means an empty book at seq 0, the same thing the WebSocket sends.
    return snapshot
      ? { market, seq: snapshot.seq, bids: snapshot.bids.slice(0, limit), asks: snapshot.asks.slice(0, limit) }
      : { market, seq: 0, bids: [], asks: [] };
  });

  registry.define(app, {
    method: 'get', path: '/api/v1/ticker', summary: '24h statistics', tags: ['market data'], auth: 'public', query: tickerQuery,
    responses: { 200: { description: 'One market, or all of them. Markets that have not traded are left out.', schema: tickerResponse } },
  }, async (request) => {
    const { market } = tickerQuery.parse(request.query);
    if (market) known(market);
    const symbols = market ? [market] : markets.list().map((m) => m.symbol);
    const found = await Promise.all(symbols.map((symbol) => readJson<TickerSnapshot>(redis, KEY.ticker(symbol))));
    return { tickers: found.filter((ticker): ticker is TickerSnapshot => ticker !== null) };
  });

  registry.define(app, {
    method: 'get', path: '/api/v1/trades', summary: 'Recent public trades', tags: ['market data'], auth: 'public', query: publicTradesQuery,
    responses: { 200: { description: 'Newest first. `side` is the taker’s side.', schema: z.object({ trades: z.array(publicTradeDto) }) }, 404: { description: 'Unknown market' } },
  }, async (request) => {
    const { market, limit } = publicTradesQuery.parse(request.query);
    known(market);
    const rows = await repo.recentTrades(market, limit);
    return { trades: rows.map((row) => ({ tradeId: row.engineSeq.toString(), price: row.price.toString(), quantity: row.quantity.toString(), side: row.takerSide, time: row.createdAt.getTime() })) };
  });

  registry.define(app, {
    method: 'get', path: '/api/v1/klines', summary: 'Candles', tags: ['market data'], auth: 'public', query: klinesQuery,
    responses: { 200: { description: 'Oldest first, aligned to UTC. Periods with no trades have no candle.', schema: z.object({ klines: z.array(klineDto) }) }, 404: { description: 'Unknown market' } },
  }, async (request) => {
    const { market, interval, limit } = klinesQuery.parse(request.query);
    known(market);
    const rows = await repo.klines(market, KLINE_INTERVALS[interval], limit);
    return { klines: rows.map((row) => ({ t: row.t, o: row.o.toString(), h: row.h.toString(), l: row.l.toString(), c: row.c.toString(), v: row.v.toString() })) };
  });
}
