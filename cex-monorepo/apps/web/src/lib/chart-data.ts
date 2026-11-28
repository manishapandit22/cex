/* eslint-disable no-restricted-syntax, no-restricted-globals --
   The charting library only accepts JavaScript numbers. This is the one file where scaled money becomes a float,
   and only to draw it: nothing computed from these numbers is ever shown as an amount, sent to the API, or
   compared with a balance. Everything else in apps/web is BigInt (see the lint rule in .eslintrc.cjs). */
import { fromScaled } from '@cex/money';
import type { KlineDto, KlineFrame } from '@cex/types';

/** A scaled amount as a number, for drawing only. */
export function toChartNumber(scaled: string): number {
  return Number(fromScaled(BigInt(scaled)));
}

export interface ChartCandle { time: number; open: number; high: number; low: number; close: number; }
export interface ChartVolume { time: number; value: number; color: string; }

/** `time` is in seconds, the chart's unit; the API's `t` is milliseconds. */
export function toCandle(k: Pick<KlineDto, 't' | 'o' | 'h' | 'l' | 'c'>): ChartCandle {
  return { time: Math.floor(k.t / 1000), open: toChartNumber(k.o), high: toChartNumber(k.h), low: toChartNumber(k.l), close: toChartNumber(k.c) };
}

export function toVolume(k: Pick<KlineDto, 't' | 'o' | 'c' | 'v'>, up: string, down: string): ChartVolume {
  return { time: Math.floor(k.t / 1000), value: toChartNumber(k.v), color: BigInt(k.c) >= BigInt(k.o) ? up : down };
}

/** A live frame has the same fields as a history row. */
export const frameToKline = (frame: KlineFrame): KlineDto => ({ t: frame.t, o: frame.o, h: frame.h, l: frame.l, c: frame.c, v: frame.v });
