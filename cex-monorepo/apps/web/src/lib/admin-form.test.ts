import { describe, expect, it } from 'vitest';
import { checkFeeBps, formatBps } from './admin-form';

describe('checkFeeBps', () => {
  it('accepts whole basis points from 0 to 1000, including leading zeros', () => {
    expect(checkFeeBps('8', 'maker')).toEqual({ error: null, value: 8 });
    expect(checkFeeBps(' 10 ', 'taker')).toEqual({ error: null, value: 10 });
    expect(checkFeeBps('0', 'maker')).toEqual({ error: null, value: 0 });
    expect(checkFeeBps('1000', 'maker')).toEqual({ error: null, value: 1000 });
    expect(checkFeeBps('007', 'maker')).toEqual({ error: null, value: 7 });
  });

  it('explains what is wrong', () => {
    expect(checkFeeBps('', 'maker').error).toBe('Enter the maker fee.');
    expect(checkFeeBps('1001', 'taker').error).toBe('The taker fee can be at most 1000 basis points (10%).');
    for (const bad of ['-1', '1.5', '1e2', 'abc', '10 000', '12345', '+5']) {
      expect(checkFeeBps(bad, 'maker').error, bad).toBe('The maker fee must be a whole number of basis points.');
    }
  });
});

describe('formatBps', () => {
  it('shows basis points as a percentage', () => {
    expect(formatBps(8)).toBe('0.08%');
    expect(formatBps(10)).toBe('0.10%');
    expect(formatBps(100)).toBe('1.00%');
    expect(formatBps(0)).toBe('0.00%');
    expect(formatBps(1000)).toBe('10.00%');
  });
});
