import { describe, expect, it } from 'vitest';
import { SCALE, lockForBuyLimit } from '@cex/money';
import { percentAmount, toggleFlag, validateOrder, type MarketRules, type OrderInput } from './order-form';
import { parseInputToScaled } from './format';

const S = (text: string): bigint => parseInputToScaled(text)!;
const rules: MarketRules = {
  symbol: 'SOL_USDT', baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: S('0.01'), lotSize: S('0.001'), minNotional: S('1'), status: 'ACTIVE',
};
const rich = { base: S('100'), quote: S('10000') };
const input = (over: Partial<OrderInput> = {}): OrderInput => ({
  side: 'BUY', type: 'LIMIT', price: '100', quantity: '1', quoteQuantity: '', postOnly: false, ioc: false, ...over,
});

describe('percentAmount (the slider)', () => {
  it('sell: a share of the base balance, cut to the lot size', () => {
    expect(percentAmount(25, 'SELL', 'LIMIT', rich, rules, null)).toBe(S('25'));
    expect(percentAmount(100, 'SELL', 'MARKET', rich, rules, null)).toBe(S('100'));
    // 33.33333333 SOL is not a lot multiple; 25% of 0.123456 = 0.030864 -> 0.030
    expect(percentAmount(25, 'SELL', 'LIMIT', { base: S('0.123456'), quote: 0n }, rules, null)).toBe(S('0.030'));
  });

  it('limit buy: the quantity that share of the quote balance buys at the price, never more than the budget', () => {
    expect(percentAmount(50, 'BUY', 'LIMIT', rich, rules, S('100'))).toBe(S('50'));
    expect(percentAmount(100, 'BUY', 'LIMIT', rich, rules, S('100'))).toBe(S('100'));
    for (const pct of [25, 50, 75, 100] as const) {
      for (const price of ['0.01', '99.99', '142.5', '33333.33', '0.07']) {
        const quantity = percentAmount(pct, 'BUY', 'LIMIT', rich, rules, S(price))!;
        expect(quantity % rules.lotSize, `${pct}% @ ${price}`).toBe(0n);
        expect(lockForBuyLimit(S(price), quantity), `${pct}% @ ${price}`).toBeLessThanOrEqual((rich.quote * BigInt(pct)) / 100n);
      }
    }
  });

  it('market buy: that share of the quote balance as the amount to spend', () => {
    expect(percentAmount(75, 'BUY', 'MARKET', rich, rules, null)).toBe(S('7500'));
  });

  it('cannot size a limit buy without a price, and is zero for an empty balance', () => {
    expect(percentAmount(50, 'BUY', 'LIMIT', rich, rules, null)).toBeNull();
    expect(percentAmount(50, 'BUY', 'LIMIT', rich, rules, 0n)).toBeNull();
    expect(percentAmount(100, 'SELL', 'LIMIT', { base: 0n, quote: 0n }, rules, null)).toBe(0n);
    expect(percentAmount(100, 'BUY', 'LIMIT', { base: 0n, quote: 0n }, rules, S('100'))).toBe(0n);
  });

  it('is exact on balances a float cannot hold', () => {
    const big = { base: 0n, quote: 9_007_199_254_740_993n };
    expect(percentAmount(100, 'BUY', 'MARKET', big, rules, null)).toBe(9_007_199_254_740_993n);
    const quantity = percentAmount(100, 'BUY', 'LIMIT', big, rules, SCALE)!; // price 1.00000000
    expect(quantity).toBe(roundToLot(9_007_199_254_740_993n));
  });
});

function roundToLot(value: bigint): bigint { return (value / rules.lotSize) * rules.lotSize; }

describe('validateOrder', () => {
  it('accepts a good limit buy and builds the request, with total and lock', () => {
    const result = validateOrder(input(), rules, rich);
    expect(result.errors).toEqual({});
    expect(result.request).toEqual({ market: 'SOL_USDT', side: 'BUY', type: 'LIMIT', price: S('100').toString(), quantity: S('1').toString(), postOnly: false, ioc: false });
    expect(result.total).toBe(S('100'));
    expect(result.lock).toEqual({ asset: 'USDT', amount: S('100') });
  });

  it('checks price and quantity: empty, garbage, zero, negative, tick, lot', () => {
    expect(validateOrder(input({ price: '' }), rules, rich).errors.price).toBe('Enter a price.');
    expect(validateOrder(input({ price: 'abc' }), rules, rich).errors.price).toBe('Enter a valid price.');
    expect(validateOrder(input({ price: '-5' }), rules, rich).errors.price).toBe('Enter a valid price.');
    expect(validateOrder(input({ price: '0' }), rules, rich).errors.price).toBe('Price must be greater than zero.');
    expect(validateOrder(input({ price: '100.005' }), rules, rich).errors.price).toBe('Price must be a multiple of 0.01.');
    expect(validateOrder(input({ quantity: '1.0005' }), rules, rich).errors.quantity).toBe('Quantity must be a multiple of 0.001.');
    expect(validateOrder(input({ quantity: '' }), rules, rich).errors.quantity).toBe('Enter a quantity.');
    expect(validateOrder(input({ quantity: '0' }), rules, rich).errors.quantity).toBe('Quantity must be greater than zero.');
    expect(validateOrder(input({ quantity: '1e3' }), rules, rich).errors.quantity).toBe('Enter a valid quantity.');
  });

  it('checks the minimum order value', () => {
    const small = validateOrder(input({ price: '0.01', quantity: '0.001' }), rules, rich);
    expect(small.errors.quantity).toBe('Order value must be at least 1 USDT.');
    expect(small.request).toBeUndefined();
    expect(validateOrder(input({ price: '0.01', quantity: '100' }), rules, rich).errors).toEqual({});
  });

  it('checks the balance for each kind of order, naming the asset and the amounts', () => {
    expect(validateOrder(input({ price: '100', quantity: '200' }), rules, rich).errors.quantity).toBe('Not enough USDT: this needs 20,000, you have 10,000.');
    expect(validateOrder(input({ side: 'SELL', quantity: '101' }), rules, rich).errors.quantity).toBe('Not enough SOL: this needs 101, you have 100.');
    expect(validateOrder(input({ side: 'BUY', type: 'MARKET', quoteQuantity: '10001' }), rules, rich).errors.quoteQuantity).toBe('Not enough USDT: this needs 10,001, you have 10,000.');
    expect(validateOrder(input({ price: '100', quantity: '100' }), rules, rich).errors).toEqual({}); // exactly all of it
  });

  it('market orders: sell takes a quantity, buy takes an amount to spend, neither takes a price', () => {
    const sell = validateOrder(input({ side: 'SELL', type: 'MARKET', price: 'ignored', quantity: '2' }), rules, rich);
    expect(sell.request).toEqual({ market: 'SOL_USDT', side: 'SELL', type: 'MARKET', quantity: S('2').toString(), postOnly: false, ioc: false });
    const buy = validateOrder(input({ side: 'BUY', type: 'MARKET', quantity: 'ignored', quoteQuantity: '250' }), rules, rich);
    expect(buy.request).toEqual({ market: 'SOL_USDT', side: 'BUY', type: 'MARKET', quoteQuantity: S('250').toString(), postOnly: false, ioc: false });
    expect(validateOrder(input({ side: 'BUY', type: 'MARKET', quoteQuantity: '0.5' }), rules, rich).errors.quoteQuantity).toBe('Spend at least 1 USDT.');
    expect(validateOrder(input({ side: 'BUY', type: 'MARKET', quoteQuantity: '' }), rules, rich).errors.quoteQuantity).toBe('Enter how much USDT to spend.');
  });

  it('flags: post-only and IOC are exclusive and limit-only', () => {
    expect(validateOrder(input({ postOnly: true, ioc: true }), rules, rich).errors.form).toBe('Post-only and IOC cannot be combined.');
    expect(validateOrder(input({ type: 'MARKET', side: 'SELL', postOnly: true }), rules, rich).errors.form).toBe('Post-only and IOC apply to limit orders only.');
    expect(validateOrder(input({ postOnly: true }), rules, rich).request?.postOnly).toBe(true);
    expect(validateOrder(input({ ioc: true }), rules, rich).request?.ioc).toBe(true);
    expect(toggleFlag({ postOnly: false, ioc: true }, 'postOnly', true)).toEqual({ postOnly: true, ioc: false });
    expect(toggleFlag({ postOnly: true, ioc: false }, 'ioc', true)).toEqual({ postOnly: false, ioc: true });
    expect(toggleFlag({ postOnly: true, ioc: false }, 'postOnly', false)).toEqual({ postOnly: false, ioc: false });
  });

  it('refuses to send into a halted market, and says cancels still work', () => {
    const halted = validateOrder(input(), { ...rules, status: 'HALTED' }, rich);
    expect(halted.errors.form).toBe('This market is halted. You can still cancel open orders.');
    expect(halted.request).toBeUndefined();
  });

  it('never yields NaN, a negative, or an unsafe-integer rounding in anything it shows', () => {
    const results = [
      validateOrder(input({ price: '9007199254740.99', quantity: '0.001' }), rules, { base: 0n, quote: 1n }),
      validateOrder(input({ price: '99999999999', quantity: '99999999' }), rules, rich),
      validateOrder(input({ price: '.', quantity: ' ' }), rules, rich),
    ];
    for (const result of results) {
      const text = JSON.stringify(result.errors);
      expect(text).not.toMatch(/NaN|undefined|Infinity/);
      expect(text).not.toMatch(/-\d/);
    }
    expect(validateOrder(input({ price: '9007199254740.99', quantity: '0.001' }), rules, { base: 0n, quote: 1n }).errors.quantity).toMatch(/^Not enough USDT/);
  });
});
