import { SCALE, lockForBuyLimit, mulDiv } from '@cex/money';
import { formatAmount, formatPrice, formatQty, parseInputToScaled } from './format';

/**
 * What the order panel needs to decide: how much a slider click means, whether the order can be sent, and what
 * to say when it cannot. All BigInt; nothing here can produce NaN, a negative amount, or a float rounding error.
 * The checks mirror the engine's (tick, lot, minimum value, balance), which stays the authority.
 */

export type Side = 'BUY' | 'SELL';
export type OrderKind = 'LIMIT' | 'MARKET';
export type Percent = 25 | 50 | 75 | 100;

export interface MarketRules {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  tickSize: bigint;
  lotSize: bigint;
  minNotional: bigint;
  status: string;
}

export interface Available { base: bigint; quote: bigint; }

export interface OrderInput {
  side: Side;
  type: OrderKind;
  price: string;
  quantity: string;
  /** What a market buy spends, in the quote asset. */
  quoteQuantity: string;
  postOnly: boolean;
  ioc: boolean;
}

export interface OrderRequestBody {
  market: string;
  side: Side;
  type: OrderKind;
  price?: string;
  quantity?: string;
  quoteQuantity?: string;
  postOnly: boolean;
  ioc: boolean;
}

export type FieldErrors = { [K in 'price' | 'quantity' | 'quoteQuantity' | 'form']?: string | undefined };

export interface Validation {
  errors: FieldErrors;
  /** Present only when there are no errors. */
  request?: OrderRequestBody;
  /** What the order will hold while it is open: quote for a buy, base for a sell. */
  lock?: { asset: string; amount: bigint };
  /** Price times quantity, for display. */
  total?: bigint;
}

const roundDown = (value: bigint, step: bigint): bigint => (step > 0n ? (value / step) * step : value);

/**
 * The amount a percent-slider click means, from the available balance. It never asks for more than the balance
 * covers: a buy's quantity is rounded down so price × quantity stays within the budget, and quantities are cut to
 * the lot size. Returns null when it cannot be worked out (no price yet for a limit buy).
 *  - sell: that share of the base balance, as a quantity;
 *  - limit buy: the quantity that share of the quote balance buys at `price`;
 *  - market buy: that share of the quote balance, as the amount to spend.
 */
export function percentAmount(pct: Percent, side: Side, type: OrderKind, available: Available, rules: Pick<MarketRules, 'lotSize'>, price: bigint | null): bigint | null {
  const share = (balance: bigint): bigint => (balance * BigInt(pct)) / 100n;
  if (side === 'SELL') return roundDown(share(available.base), rules.lotSize);
  const budget = share(available.quote);
  if (type === 'MARKET') return budget;
  if (price === null || price <= 0n) return null;
  return roundDown(mulDiv(budget, SCALE, price), rules.lotSize);
}

function multipleError(value: bigint, step: bigint, what: string, show: (v: bigint) => string): string | undefined {
  return step > 0n && value % step !== 0n ? `${what} must be a multiple of ${show(step)}.` : undefined;
}

/** Checks the form against the market and balances; on success returns the request body to send. */
export function validateOrder(input: OrderInput, rules: MarketRules, available: Available): Validation {
  const errors: FieldErrors = {};
  const { side, type } = input;
  const limit = type === 'LIMIT';
  const marketBuy = type === 'MARKET' && side === 'BUY';
  const quoteName = rules.quoteAsset;
  const baseName = rules.baseAsset;

  if (rules.status !== 'ACTIVE') errors.form = 'This market is halted. You can still cancel open orders.';
  if (input.postOnly && input.ioc) errors.form = 'Post-only and IOC cannot be combined.';
  if (type === 'MARKET' && (input.postOnly || input.ioc)) errors.form = 'Post-only and IOC apply to limit orders only.';

  let price: bigint | undefined;
  let quantity: bigint | undefined;
  let quoteQuantity: bigint | undefined;

  if (limit) {
    const parsed = parseInputToScaled(input.price);
    if (input.price.trim() === '') errors.price = 'Enter a price.';
    else if (parsed === null) errors.price = 'Enter a valid price.';
    else if (parsed <= 0n) errors.price = 'Price must be greater than zero.';
    else errors.price = multipleError(parsed, rules.tickSize, 'Price', (v) => formatPrice(v, rules.tickSize, { grouped: false }));
    if (parsed !== null && parsed > 0n) price = parsed;
  }

  if (marketBuy) {
    const parsed = parseInputToScaled(input.quoteQuantity);
    if (input.quoteQuantity.trim() === '') errors.quoteQuantity = `Enter how much ${quoteName} to spend.`;
    else if (parsed === null) errors.quoteQuantity = 'Enter a valid amount.';
    else if (parsed <= 0n) errors.quoteQuantity = 'Amount must be greater than zero.';
    else if (parsed < rules.minNotional) errors.quoteQuantity = `Spend at least ${formatAmount(rules.minNotional)} ${quoteName}.`;
    if (parsed !== null && parsed > 0n) quoteQuantity = parsed;
  } else {
    const parsed = parseInputToScaled(input.quantity);
    if (input.quantity.trim() === '') errors.quantity = 'Enter a quantity.';
    else if (parsed === null) errors.quantity = 'Enter a valid quantity.';
    else if (parsed <= 0n) errors.quantity = 'Quantity must be greater than zero.';
    else errors.quantity = multipleError(parsed, rules.lotSize, 'Quantity', (v) => formatQty(v, rules.lotSize, { grouped: false }));
    if (parsed !== null && parsed > 0n) quantity = parsed;
  }

  const total = limit && price !== undefined && quantity !== undefined ? mulDiv(price, quantity, SCALE) : undefined;
  if (total !== undefined && total < rules.minNotional && !errors.price && !errors.quantity) {
    errors.quantity = `Order value must be at least ${formatAmount(rules.minNotional)} ${quoteName}.`;
  }

  let lock: Validation['lock'];
  if (side === 'SELL' && quantity !== undefined) lock = { asset: baseName, amount: quantity };
  else if (marketBuy && quoteQuantity !== undefined) lock = { asset: quoteName, amount: quoteQuantity };
  else if (side === 'BUY' && price !== undefined && quantity !== undefined) lock = { asset: quoteName, amount: lockForBuyLimit(price, quantity) };

  if (lock) {
    const have = lock.asset === baseName ? available.base : available.quote;
    const field = marketBuy ? 'quoteQuantity' : 'quantity';
    if (lock.amount > have && !errors[field]) errors[field] = `Not enough ${lock.asset}: this needs ${formatAmount(lock.amount)}, you have ${formatAmount(have)}.`;
  }

  for (const key of Object.keys(errors) as Array<keyof FieldErrors>) if (errors[key] === undefined) delete errors[key];
  if (Object.keys(errors).length > 0) return { errors, ...(lock ? { lock } : {}), ...(total === undefined ? {} : { total }) };

  const request: OrderRequestBody = {
    market: rules.symbol, side, type, postOnly: limit && input.postOnly, ioc: limit && input.ioc,
    ...(price === undefined ? {} : { price: price.toString() }),
    ...(quantity === undefined ? {} : { quantity: quantity.toString() }),
    ...(quoteQuantity === undefined ? {} : { quoteQuantity: quoteQuantity.toString() }),
  };
  return { errors, request, ...(lock ? { lock } : {}), ...(total === undefined ? {} : { total }) };
}

/** Post-only and IOC cannot both be on: turning one on turns the other off. */
export function toggleFlag(input: Pick<OrderInput, 'postOnly' | 'ioc'>, flag: 'postOnly' | 'ioc', on: boolean): Pick<OrderInput, 'postOnly' | 'ioc'> {
  if (!on) return { ...input, [flag]: false };
  return flag === 'postOnly' ? { postOnly: true, ioc: false } : { postOnly: false, ioc: true };
}
