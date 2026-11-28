import { describe, expect, it } from 'vitest';
import { checkMove } from './wallet-form';

const have = 150_000_000_000n; // 1,500

describe('checkMove', () => {
  it('accepts a good amount and returns it scaled', () => {
    expect(checkMove('deposit', '250.5', 'USDT', 0n)).toEqual({ error: null, amount: 25_050_000_000n });
    expect(checkMove('withdraw', '1500', 'USDT', have)).toEqual({ error: null, amount: have }); // exactly all of it
  });

  it('says what is wrong with an empty, garbled, zero or too precise amount', () => {
    expect(checkMove('deposit', '', 'USDT', 0n).error).toBe('Enter an amount.');
    expect(checkMove('deposit', '   ', 'USDT', 0n).error).toBe('Enter an amount.');
    for (const bad of ['abc', '-5', '1e3', '1,000', '1.123456789', '..']) {
      expect(checkMove('deposit', bad, 'USDT', 0n).error, bad).toBe('Enter a valid amount, with at most 8 decimal places.');
    }
    expect(checkMove('deposit', '0', 'USDT', 0n).error).toBe('The amount must be greater than zero.');
    expect(checkMove('deposit', '0.00000000', 'USDT', 0n).error).toBe('The amount must be greater than zero.');
  });

  it('needs an asset', () => {
    expect(checkMove('deposit', '5', '', 0n).error).toBe('Choose an asset.');
  });

  it('stops a withdrawal above the available balance, but leaves deposit limits to the server', () => {
    expect(checkMove('withdraw', '1500.00000001', 'USDT', have).error).toBe('You only have 1,500 USDT available.');
    expect(checkMove('withdraw', '1', 'SOL', 0n).error).toBe('You only have 0 SOL available.');
    expect(checkMove('deposit', '999999999', 'USDT', 0n).error).toBeNull();
  });

  it('is exact where a float would not be', () => {
    const big = 9_007_199_254_740_993n;
    expect(checkMove('withdraw', '90071992.54740993', 'X', big)).toEqual({ error: null, amount: big });
    expect(checkMove('withdraw', '90071992.54740994', 'X', big).error).toMatch(/only have/);
  });
});
