import { describe, expect, it } from 'vitest';
import {
  barWidth, changeBps, decimalsForStep, formatAmount, formatCompact, formatPct, formatPrice, formatQty, parseInputToScaled, toInputText,
} from './format';

const TICK = '1000000'; // 0.01
const LOT = '100000'; // 0.001

describe('decimalsForStep', () => {
  it('derives places from the step', () => {
    expect(decimalsForStep(TICK)).toBe(2);
    expect(decimalsForStep(LOT)).toBe(3);
    expect(decimalsForStep('100000000')).toBe(0);
    expect(decimalsForStep('1')).toBe(8);
    expect(decimalsForStep(undefined)).toBe(8);
    expect(decimalsForStep('0')).toBe(8);
    expect(decimalsForStep('garbage')).toBe(8);
  });
});

describe('formatPrice / formatQty', () => {
  it('shows the places the tick or lot allows, grouped, never rounded up', () => {
    expect(formatPrice('14250000000', TICK)).toBe('142.50');
    expect(formatPrice('123456789012345', TICK)).toBe('1,234,567.89');
    expect(formatPrice('99999999', TICK)).toBe('0.99'); // 0.99999999 is cut, not rounded to 1.00
    expect(formatQty('150000000', LOT)).toBe('1.500');
    expect(formatQty('1', LOT)).toBe('0.000');
    expect(formatPrice('14250000000')).toBe('142.50000000');
    expect(formatPrice(14250000000n, TICK, { grouped: false })).toBe('142.50');
    expect(formatPrice('1999999999', undefined, { decimals: 0 })).toBe('19');
  });

  it('shows a dash instead of NaN or undefined for anything that is not an amount', () => {
    for (const bad of [null, undefined, '', 'abc', '1.5', '1e8', 'NaN']) {
      expect(formatPrice(bad as never, TICK)).toBe('—');
      expect(formatQty(bad as never, LOT)).toBe('—');
      expect(formatAmount(bad as never)).toBe('—');
    }
  });

  it('keeps the sign and never prints -0', () => {
    expect(formatPrice('-250000000', TICK)).toBe('-2.50');
    expect(formatPrice(0n, TICK)).toBe('0.00');
    expect(formatPrice('0', TICK)).not.toContain('-');
  });

  it('is exact above the float-safe range', () => {
    const huge = '9007199254740993'; // 2^53 + 1, which a float cannot hold
    expect(formatPrice(huge, TICK)).toBe('90,071,992.54');
    expect(formatAmount('900719925474099300000000')).toBe('9,007,199,254,740,993');
  });
});

describe('formatAmount', () => {
  it('trims trailing zeros and groups thousands', () => {
    expect(formatAmount('500000000000')).toBe('5,000');
    expect(formatAmount('150000000')).toBe('1.5');
    expect(formatAmount('1')).toBe('0.00000001');
    expect(formatAmount('0')).toBe('0');
    expect(formatAmount('123456789', { grouped: false })).toBe('1.23456789');
    expect(formatAmount('-150000000')).toBe('-1.5');
  });
});

describe('changeBps / formatPct', () => {
  it('computes the 24h change in basis points, exactly', () => {
    expect(changeBps('14250000000', '13675000000')).toBe(420n); // +4.20%
    expect(changeBps('9000000000', '10000000000')).toBe(-1000n);
    expect(changeBps('100', '100')).toBe(0n);
  });

  it('has no change to show without an open price', () => {
    expect(changeBps('100', '0')).toBeNull();
    expect(changeBps('100', null)).toBeNull();
    expect(changeBps('x', '100')).toBeNull();
    expect(formatPct(null)).toBe('—');
  });

  it('formats signed percentages', () => {
    expect(formatPct(420n)).toBe('+4.20%');
    expect(formatPct(-1005n)).toBe('-10.05%');
    expect(formatPct(5n)).toBe('+0.05%');
    expect(formatPct(0n)).toBe('0.00%');
  });
});

describe('formatCompact', () => {
  it('shortens large volumes', () => {
    expect(formatCompact('120000000000000')).toBe('1.2M');
    expect(formatCompact('34050000000000')).toBe('340.5K');
    expect(formatCompact('5000000000000000')).toBe('50.0M');
    expect(formatCompact('250000000000')).toBe('2.5K');
    expect(formatCompact('25012345678')).toBe('250.12');
    expect(formatCompact('99990000000000000000')).toBe('999.9B');
    expect(formatCompact(null)).toBe('—');
  });
});

describe('parseInputToScaled', () => {
  it('parses what people type', () => {
    expect(parseInputToScaled('12')).toBe(1_200_000_000n);
    expect(parseInputToScaled('12.5')).toBe(1_250_000_000n);
    expect(parseInputToScaled('.5')).toBe(50_000_000n);
    expect(parseInputToScaled('5.')).toBe(500_000_000n);
    expect(parseInputToScaled('0.00000001')).toBe(1n);
    expect(parseInputToScaled('  7  ')).toBe(700_000_000n);
    expect(parseInputToScaled('0')).toBe(0n);
    expect(parseInputToScaled('007.50')).toBe(750_000_000n);
  });

  it('is exact for values a float cannot hold', () => {
    expect(parseInputToScaled('90071992.54740993')).toBe(9_007_199_254_740_993n);
    expect(parseInputToScaled('0.1')).toBe(10_000_000n);
    expect(parseInputToScaled('0.3')).toBe(30_000_000n);
  });

  it('refuses everything that is not a plain non-negative decimal', () => {
    for (const bad of ['', ' ', '.', '-1', '+1', '1e5', '1,000', '1.2.3', 'abc', '1 2', '0x10', '1.123456789', 'NaN', 'Infinity', '--1']) {
      expect(parseInputToScaled(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('round-trips through toInputText', () => {
    for (const text of ['1', '0.5', '123.456', '0.00000001', '1000000']) {
      expect(toInputText(parseInputToScaled(text)!)).toBe(text);
    }
  });
});

describe('barWidth', () => {
  it('gives whole-percent widths from BigInt, clamped to 0..100', () => {
    expect(barWidth('50', '200')).toBe('25%');
    expect(barWidth('200', '200')).toBe('100%');
    expect(barWidth('999', '200')).toBe('100%');
    expect(barWidth('1', '200')).toBe('0%');
    expect(barWidth('0', '200')).toBe('0%');
    expect(barWidth('5', '0')).toBe('0%');
    expect(barWidth(null, '10')).toBe('0%');
    expect(barWidth('9007199254740993', '18014398509481986')).toBe('50%');
  });
});
