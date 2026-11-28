import { KLINE_INTERVALS, type KlineFrame, type KlineInterval } from '@cex/types';

interface Candle { t: number; o: bigint; h: bigint; l: bigint; c: bigint; v: bigint; }

export type CandlesJson = Array<[KlineInterval, number, string, string, string, string, string]>;

const INTERVALS = Object.keys(KLINE_INTERVALS) as KlineInterval[];

function frame(market: string, interval: KlineInterval, candle: Candle, closed: boolean): KlineFrame {
  return {
    e: 'kline', s: market, i: interval, t: candle.t, o: candle.o.toString(), h: candle.h.toString(),
    l: candle.l.toString(), c: candle.c.toString(), v: candle.v.toString(), x: closed,
  };
}

/**
 * The in-progress candle of every interval for one market. Candles are aligned to UTC (`t` is a multiple of
 * the interval). A candle closes when a trade lands in a later one, or when `closeDue` sees its time pass.
 * Intervals with no trades have no candle: nothing is carried forward.
 */
export class CandleBuilder {
  private readonly current = new Map<KlineInterval, Candle>();

  constructor(private readonly market: string) {}

  /** Returns the frames to publish: for each interval, the closed candle if one just ended, then the updated one. */
  add(price: bigint, quantity: bigint, ts: number): KlineFrame[] {
    const frames: KlineFrame[] = [];
    for (const interval of INTERVALS) {
      const length = KLINE_INTERVALS[interval];
      const open = this.current.get(interval);
      const start = Math.max(Math.floor(ts / length) * length, open?.t ?? 0);
      let candle = open;
      if (candle && candle.t === start) {
        if (price > candle.h) candle.h = price;
        if (price < candle.l) candle.l = price;
        candle.c = price;
        candle.v += quantity;
      } else {
        if (candle) frames.push(frame(this.market, interval, candle, true));
        candle = { t: start, o: price, h: price, l: price, c: price, v: quantity };
        this.current.set(interval, candle);
      }
      frames.push(frame(this.market, interval, candle, false));
    }
    return frames;
  }

  /** Closes candles whose time has passed without a later trade. */
  closeDue(now: number): KlineFrame[] {
    const frames: KlineFrame[] = [];
    for (const [interval, candle] of this.current) {
      if (now >= candle.t + KLINE_INTERVALS[interval]) {
        frames.push(frame(this.market, interval, candle, true));
        this.current.delete(interval);
      }
    }
    return frames;
  }

  toJSON(): CandlesJson {
    return [...this.current].map(([i, c]) => [i, c.t, c.o.toString(), c.h.toString(), c.l.toString(), c.c.toString(), c.v.toString()]);
  }

  static fromJSON(market: string, data: CandlesJson): CandleBuilder {
    const builder = new CandleBuilder(market);
    for (const [i, t, o, h, l, c, v] of data) builder.current.set(i, { t, o: BigInt(o), h: BigInt(h), l: BigInt(l), c: BigInt(c), v: BigInt(v) });
    return builder;
  }
}
