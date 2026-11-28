import { z } from 'zod';
import { KLINE_INTERVALS } from '@cex/types';

const market = z.string().regex(/^[A-Z0-9]{2,12}_[A-Z0-9]{2,12}$/, 'Expected a market symbol such as SOL_USDT.');
const money = z.string().regex(/^\d+$/);

export const depthQuery = z.object({ market, limit: z.coerce.number().int().min(1).max(50).default(20) }).strict();
export const tickerQuery = z.object({ market: market.optional() }).strict();
export const publicTradesQuery = z.object({ market, limit: z.coerce.number().int().min(1).max(200).default(50) }).strict();
export const klinesQuery = z.object({
  market,
  interval: z.enum(Object.keys(KLINE_INTERVALS) as [keyof typeof KLINE_INTERVALS, ...Array<keyof typeof KLINE_INTERVALS>]).default('15m'),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
}).strict();

const levels = z.array(z.tuple([money, money]));
export const depthResponse = z.object({ market: z.string(), seq: z.number().int(), bids: levels, asks: levels });
export const tickerDto = z.object({ market: z.string(), last: money, open24h: money, high24h: money, low24h: money, volume24h: money, ts: z.number() });
export const tickerResponse = z.object({ tickers: z.array(tickerDto) });
export const publicTradeDto = z.object({ tradeId: z.string(), price: money, quantity: money, side: z.enum(['BUY', 'SELL']), time: z.number() });
export const klineDto = z.object({ t: z.number(), o: money, h: money, l: money, c: money, v: money });
