import { z } from 'zod';
import { zScaledString } from '@cex/money';

const market = z.string().regex(/^[A-Z0-9]{2,12}_[A-Z0-9]{2,12}$/, 'Expected a market symbol such as SOL_USDT.');

/**
 * Structure only: types, formats, and that a field is present when the type needs it. Business rules
 * (tick, lot, minimum notional, flag combinations) are the engine's; the service checks them early with the
 * same rules so an order that cannot succeed never reaches the queue.
 */
export const placeOrderSchema = z.object({
  market,
  side: z.enum(['BUY', 'SELL']),
  type: z.enum(['LIMIT', 'MARKET']),
  price: zScaledString().max(30).optional(),
  quantity: zScaledString().max(30).optional(),
  quoteQuantity: zScaledString().max(30).optional(),
  postOnly: z.boolean().default(false),
  ioc: z.boolean().default(false),
  clientOrderId: z.string().min(1).max(64).regex(/^[A-Za-z0-9_.:-]+$/, 'Letters, digits and _ . : - only.').optional(),
}).strict();
export type PlaceOrderInput = z.infer<typeof placeOrderSchema>;

export const orderIdParams = z.object({ orderId: z.string().uuid() }).strict();
export const cancelQuery = z.object({ market: market.optional() }).strict();
export const openOrdersQuery = z.object({ market: market.optional() }).strict();

/** Section 6.1: cursor-based, default 50, at most 200. */
export const pageQuery = z.object({
  market: market.optional(),
  cursor: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
export type PageQuery = z.infer<typeof pageQuery>;

const instant = z.string().datetime({ offset: true });
const side = z.enum(['BUY', 'SELL']);

/** Order history filters (Phase 17): market, side, final status, and a creation-time range (inclusive). */
export const orderHistoryQuery = pageQuery.extend({
  side: side.optional(),
  status: z.enum(['FILLED', 'CANCELLED', 'REJECTED']).optional(),
  from: instant.optional(),
  to: instant.optional(),
});
/** Own-trade filters: `side` is the user's side of the trade. */
export const myTradesQuery = pageQuery.extend({ side: side.optional(), from: instant.optional(), to: instant.optional() });

// ----- responses (documented in OpenAPI; money is always a string) -----

const money = z.string().regex(/^\d+$/);
const iso = z.string().datetime();

export const orderDto = z.object({
  orderId: z.string().uuid(),
  clientOrderId: z.string().nullable(),
  market: z.string(),
  side: z.enum(['BUY', 'SELL']),
  type: z.enum(['LIMIT', 'MARKET']),
  price: money.nullable(),
  quantity: money,
  quoteQuantity: money.nullable(),
  filledQuantity: money,
  status: z.enum(['NEW', 'OPEN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'REJECTED']),
  postOnly: z.boolean(),
  ioc: z.boolean(),
  rejectReason: z.string().nullable(),
  createdAt: iso,
  updatedAt: iso,
});

export const placeOrderResponse = z.object({
  orderId: z.string().uuid(),
  status: z.enum(['PENDING', 'NEW', 'OPEN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'REJECTED']),
  filledQuantity: money.optional(),
});

export const tradeDto = z.object({
  tradeId: z.string(),
  market: z.string(),
  price: money,
  quantity: money,
  side: z.enum(['BUY', 'SELL']),
  role: z.enum(['MAKER', 'TAKER']),
  fee: money,
  orderId: z.string(),
  createdAt: iso,
});

export const balanceDto = z.object({ asset: z.string(), available: money, locked: money });

export const marketDto = z.object({
  symbol: z.string(),
  baseAsset: z.string(),
  quoteAsset: z.string(),
  tickSize: money,
  lotSize: money,
  minNotional: money,
  makerFeeBps: z.number().int(),
  takerFeeBps: z.number().int(),
  status: z.enum(['ACTIVE', 'HALTED', 'DELISTED']),
});

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.record(z.unknown()) }),
});

export const paged = <T extends z.ZodTypeAny>(item: T, key: string) =>
  z.object({ [key]: z.array(item), nextCursor: z.string().nullable() });
