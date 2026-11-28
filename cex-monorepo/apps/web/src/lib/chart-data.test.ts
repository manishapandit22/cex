import { describe, expect, it } from 'vitest';
import { frameToKline, toCandle, toChartNumber, toVolume } from './chart-data';

describe('chart data (drawing only)', () => {
  it('turns scaled strings into plain numbers for the chart', () => {
    expect(toChartNumber('14250000000')).toBe(142.5);
    expect(toChartNumber('1')).toBe(0.00000001);
    expect(toChartNumber('0')).toBe(0);
  });

  it('builds a candle with the time in seconds', () => {
    expect(toCandle({ t: 1_700_000_040_000, o: '10000000000', h: '10200000000', l: '9900000000', c: '10100000000' })).toEqual({
      time: 1_700_000_040, open: 100, high: 102, low: 99, close: 101,
    });
  });

  it('colours volume by whether the candle closed up or down (a flat candle counts as up)', () => {
    const base = { t: 60_000, v: '400000000' };
    expect(toVolume({ ...base, o: '100', c: '200' }, 'U', 'D')).toEqual({ time: 60, value: 4, color: 'U' });
    expect(toVolume({ ...base, o: '200', c: '100' }, 'U', 'D').color).toBe('D');
    expect(toVolume({ ...base, o: '100', c: '100' }, 'U', 'D').color).toBe('U');
  });

  it('keeps the live frame fields the history rows have', () => {
    const frame = { e: 'kline', s: 'SOL_USDT', i: '1m', t: 60_000, o: '1', h: '2', l: '1', c: '2', v: '3', x: false } as const;
    expect(frameToKline(frame)).toEqual({ t: 60_000, o: '1', h: '2', l: '1', c: '2', v: '3' });
  });
});
