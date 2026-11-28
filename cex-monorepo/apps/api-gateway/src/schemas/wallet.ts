import { z } from 'zod';
import { zScaledString } from '@cex/money';

const asset = z.string().regex(/^[A-Z0-9]{2,12}$/, 'Expected an asset symbol such as USDT.');
// The digits check runs again inside the refinement: zod still calls it after a failed regex, and BigInt('x') would throw.
const positive = zScaledString().max(30).refine((value) => /^\d+$/.test(value) && BigInt(value) > 0n, 'Must be a number greater than zero.');
const symbol = z.string().regex(/^[A-Z0-9]{2,12}_[A-Z0-9]{2,12}$/, 'Expected a market symbol such as SOL_USDT.');

export const moveFundsSchema = z.object({ asset, amount: positive }).strict();
export type MoveFundsInput = z.infer<typeof moveFundsSchema>;

export const historyQuery = z.object({
  cursor: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

const feeBps = z.number().int().min(0).max(1000);

export const createMarketSchema = z.object({
  symbol, baseAsset: asset, quoteAsset: asset, tickSize: positive, lotSize: positive, minNotional: positive,
  makerFeeBps: feeBps.default(8), takerFeeBps: feeBps.default(10),
}).strict().refine((m) => m.symbol === `${m.baseAsset}_${m.quoteAsset}`, { message: 'symbol must be BASE_QUOTE.', path: ['symbol'] });

export const updateMarketSchema = z.object({
  symbol, tickSize: positive.optional(), lotSize: positive.optional(), minNotional: positive.optional(),
  makerFeeBps: feeBps.optional(), takerFeeBps: feeBps.optional(),
}).strict();

export const symbolParams = z.object({ symbol }).strict();
export const idParams = z.object({ id: z.string().uuid() }).strict();

const money = z.string().regex(/^\d+$/);
export const balanceChange = z.object({ asset: z.string(), available: money, locked: money });
export const depositResponse = z.object({ depositId: z.string().uuid(), status: z.enum(['PENDING', 'COMPLETED']), balance: balanceChange.optional() });
export const withdrawResponse = z.object({ withdrawalId: z.string().uuid(), status: z.literal('PENDING'), balance: balanceChange.optional() });
export const historyItem = z.object({
  type: z.enum(['DEPOSIT', 'WITHDRAWAL']), id: z.string().uuid(), asset: z.string(), amount: money,
  status: z.string(), createdAt: z.string().datetime(),
});
export const queueQuery = z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'COMPLETED']).default('PENDING'), limit: z.coerce.number().int().min(1).max(200).default(100) }).strict();
export const auditQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).strict();
export const queuedWithdrawal = z.object({
  id: z.string().uuid(), userId: z.string(), email: z.string().nullable(), asset: z.string(), amount: money, status: z.string(), createdAt: z.string().datetime(),
});
export const auditEntry = z.object({ id: z.string(), actorId: z.string().nullable(), action: z.string(), meta: z.unknown(), createdAt: z.string().datetime() });
export const feesResponse = z.object({ fees: z.array(z.object({ asset: z.string(), total: money })) });
export const adminResult = z.object({ ok: z.literal(true), pending: z.boolean() });
