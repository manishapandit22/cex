import { describe, expect, it } from 'vitest';
import {
  MoneyError, SCALE, calcFee, deserialize, fromScaled, isMultipleOf, lockForBuyLimit, maxBig, minBig, mulDiv, mulDivCeil, quoteAmount, serialize, toScaled, zScaledString,
} from './index.js';

/** What the money helpers do with input they must not accept. Each of these refusals protects a balance. */
describe('toScaled refuses anything that is not a plain non-negative decimal', () => {
  it.each(['', ' ', '-1', '+1', '1e3', '1,5', '1.', '.5', '1.123456789', 'abc', '0x10', '1 000', '１２'])('rejects %j', (text) => {
    expect(() => toScaled(text)).toThrow(MoneyError);
  });
  it('accepts the edges', () => {
    expect(toScaled('0')).toBe(0n);
    expect(toScaled('0.00000001')).toBe(1n);
    expect(toScaled('123456789012345678.12345678')).toBe(12345678901234567812345678n);
  });
});

describe('fromScaled', () => {
  it('formats negatives, keeps trailing zeros on request, and trims them by default', () => {
    expect(fromScaled(-150_000_000n)).toBe('-1.5');
    expect(fromScaled(150_000_000n, { trimTrailingZeros: false })).toBe('1.50000000');
    expect(fromScaled(100_000_000n)).toBe('1');
    expect(fromScaled(100_000_000n, { trimTrailingZeros: false })).toBe('1.00000000');
    expect(fromScaled(0n)).toBe('0');
    expect(fromScaled(-1n)).toBe('-0.00000001');
  });
});

describe('division helpers', () => {
  it('refuse a zero or negative divisor rather than returning garbage', () => {
    expect(() => mulDiv(1n, 1n, 0n)).toThrow(MoneyError);
    expect(() => mulDivCeil(1n, 1n, 0n)).toThrow(MoneyError);
    expect(() => mulDivCeil(1n, 1n, -1n)).toThrow(MoneyError);
  });
  it('refuse a negative product when rounding up', () => {
    expect(() => mulDivCeil(-1n, 1n, 1n)).toThrow(MoneyError);
    expect(() => mulDivCeil(1n, -1n, 1n)).toThrow(MoneyError);
  });
  it('round the way the engine relies on: quote down, lock and fee up', () => {
    expect(quoteAmount(1n, 1n)).toBe(0n); // a single unit of each is worth less than one unit
    expect(lockForBuyLimit(1n, 1n)).toBe(1n); // but a lock never undercounts
    expect(mulDivCeil(10n, 1n, 3n)).toBe(4n);
    expect(mulDivCeil(9n, 1n, 3n)).toBe(3n);
    expect(mulDiv(10n, 1n, 3n)).toBe(3n);
    expect(quoteAmount(14_250_000_000n, 2n * SCALE)).toBe(28_500_000_000n);
  });
});

describe('calcFee', () => {
  it('rejects fee rates and amounts that cannot be real', () => {
    for (const bps of [-1, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => calcFee(1000n, bps), String(bps)).toThrow(MoneyError);
    }
    expect(() => calcFee(-1n, 10)).toThrow(MoneyError);
  });
  it('rounds up, so a tiny trade still pays something', () => {
    expect(calcFee(1n, 10)).toBe(1n);
    expect(calcFee(0n, 10)).toBe(0n);
    expect(calcFee(1000n, 0)).toBe(0n);
    expect(calcFee(10_000n, 10)).toBe(10n);
    expect(calcFee(10_001n, 10)).toBe(11n);
  });
});

describe('isMultipleOf / minBig / maxBig', () => {
  it('needs a positive step', () => {
    expect(() => isMultipleOf(10n, 0n)).toThrow(MoneyError);
    expect(() => isMultipleOf(10n, -5n)).toThrow(MoneyError);
    expect(isMultipleOf(10n, 5n)).toBe(true);
    expect(isMultipleOf(11n, 5n)).toBe(false);
    expect(isMultipleOf(0n, 5n)).toBe(true);
  });
  it('picks the smaller and the larger, in either order', () => {
    expect(minBig(1n, 2n)).toBe(1n);
    expect(minBig(2n, 1n)).toBe(1n);
    expect(maxBig(1n, 2n)).toBe(2n);
    expect(maxBig(2n, 1n)).toBe(2n);
  });
});

describe('wire format', () => {
  it('serialize turns bigint into strings at any depth and refuses what JSON cannot hold', () => {
    expect(serialize({ a: 1n, b: [2n, { c: 3n }], d: 'x', e: true, f: null })).toEqual({ a: '1', b: ['2', { c: '3' }], d: 'x', e: true, f: null });
    expect(() => serialize(1.5)).toThrow(MoneyError); // a float is never money
    expect(() => serialize(undefined)).toThrow(MoneyError);
    expect(() => serialize(() => 1)).toThrow(MoneyError);
    expect(() => serialize(Symbol('x'))).toThrow(MoneyError);
    expect(() => serialize({ nested: { bad: 2 } })).toThrow(MoneyError);
  });

  it('deserialize restores bigint only for the known money keys, and checks them', () => {
    expect(deserialize({ price: '100', orderId: '12345', nested: [{ quantity: '5' }], note: 'hi', flag: true, nothing: null })).toEqual({
      price: 100n, orderId: '12345', nested: [{ quantity: 5n }], note: 'hi', flag: true, nothing: null,
    });
    expect(deserialize({ delta: '-5' })).toEqual({ delta: -5n });
    for (const bad of ['1.5', 'abc', '', '1e5', ' 1']) expect(() => deserialize({ price: bad }), bad).toThrow(MoneyError);
    expect(deserialize('plain')).toBe('plain');
    expect(deserialize(null)).toBeNull();
  });
});

describe('zScaledString', () => {
  it('accepts digits only', () => {
    const schema = zScaledString();
    expect(schema.safeParse('0').success).toBe(true);
    expect(schema.safeParse('123456789012345678901234567890').success).toBe(true);
    for (const bad of ['', '-1', '1.5', 'x', ' 1', '1e3']) expect(schema.safeParse(bad).success, bad).toBe(false);
  });
});
