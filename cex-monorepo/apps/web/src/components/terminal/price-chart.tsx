'use client';

import { useEffect, useRef, useState } from 'react';
import type { KlineFrame } from '@cex/types';
import { KLINE_INTERVALS, type KlineInterval } from '@cex/types';
import { frameToKline, toCandle, toVolume } from '@/lib/chart-data';
import { api, ws } from '@/lib/client';
import { describeError } from '@/lib/messages';
import { cn } from '@/lib/cn';

const UP = '#0ecb81';
const DOWN = '#f6465d';
const INTERVALS = Object.keys(KLINE_INTERVALS) as KlineInterval[];

type Phase = { kind: 'loading' } | { kind: 'ready'; empty: boolean } | { kind: 'error'; message: string };

/**
 * Candlesticks with a volume histogram. History comes from /klines, then the kline stream updates the last
 * candle. The chart library is loaded in the browser only; it needs the DOM and plain numbers (lib/chart-data).
 */
export function PriceChart({ symbol }: { symbol: string }) {
  const container = useRef<HTMLDivElement>(null);
  const [interval, setIntervalValue] = useState<KlineInterval>('15m');
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    let cancelled = false;
    let dispose: (() => void) | undefined;
    setPhase({ kind: 'loading' });

    void (async () => {
      const { createChart } = await import('lightweight-charts');
      if (cancelled) return;
      const chart = createChart(element, {
        autoSize: true,
        layout: { background: { color: 'transparent' }, textColor: '#848e9c' },
        grid: { vertLines: { color: '#1c2128' }, horzLines: { color: '#1c2128' } },
        rightPriceScale: { borderColor: '#2a313a' },
        timeScale: { borderColor: '#2a313a', timeVisible: true, secondsVisible: false },
      });
      const candles = chart.addCandlestickSeries({ upColor: UP, downColor: DOWN, wickUpColor: UP, wickDownColor: DOWN, borderVisible: false });
      const volume = chart.addHistogramSeries({ priceFormat: { type: 'volume' }, priceScaleId: 'volume' });
      chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });

      const draw = (k: ReturnType<typeof frameToKline>): void => {
        candles.update(toCandle(k) as never);
        volume.update(toVolume(k, `${UP}66`, `${DOWN}66`) as never);
      };
      // Live frames can arrive before the history does; hold them and apply them after, in order.
      let history = false;
      const waiting: KlineFrame[] = [];
      const off = ws().subscribe(`kline_${interval}@${symbol}` as `kline_${string}@${string}`, (frame: KlineFrame) => {
        if (history) draw(frameToKline(frame));
        else waiting.push(frame);
      });
      dispose = () => { off(); chart.remove(); };

      try {
        const { klines } = await api.klines(symbol, interval);
        if (cancelled) return;
        candles.setData(klines.map((k) => toCandle(k)) as never);
        volume.setData(klines.map((k) => toVolume(k, `${UP}66`, `${DOWN}66`)) as never);
        history = true;
        for (const frame of waiting.splice(0)) draw(frameToKline(frame));
        chart.timeScale().fitContent();
        setPhase({ kind: 'ready', empty: klines.length === 0 && waiting.length === 0 });
      } catch (error) {
        if (!cancelled) setPhase({ kind: 'error', message: describeError(error) });
      }
    })();

    return () => { cancelled = true; dispose?.(); };
  }, [symbol, interval]);

  return (
    <section aria-label="Price chart" className="flex h-full min-h-[320px] flex-col">
      <div role="group" aria-label="Candle interval" className="flex gap-1 px-3 py-2">
        {INTERVALS.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={value === interval}
            onClick={() => setIntervalValue(value)}
            className={cn('rounded px-2 py-0.5 text-xs', value === interval ? 'bg-surface-2 text-text' : 'text-muted hover:text-text')}
          >
            {value}
          </button>
        ))}
      </div>
      <div className="relative flex-1">
        <div ref={container} className="absolute inset-0" data-testid="chart" />
        {phase.kind === 'loading' && <p className="absolute inset-0 flex items-center justify-center text-sm text-muted" aria-busy="true">Loading chart…</p>}
        {phase.kind === 'error' && <p role="alert" className="absolute inset-0 flex items-center justify-center text-sm text-down">{phase.message}</p>}
        {phase.kind === 'ready' && phase.empty && <p className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-muted">No trades yet.</p>}
      </div>
    </section>
  );
}
