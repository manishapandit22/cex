const MINUTE = 60_000;
/** The 24 h window is the current minute plus the 1,439 before it. */
export const WINDOW_MINUTES = 1440;

export interface Bucket {
  minute: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
  volume: bigint;
  trades: number;
}

export interface WindowStats {
  last: bigint | null;
  open: bigint | null;
  high: bigint | null;
  low: bigint | null;
  volume: bigint;
  trades: number;
}

export interface StatsJson {
  last: string | null;
  buckets: Array<[number, string, string, string, string, string, number]>;
}

/**
 * Rolling 24 h open/high/low/volume kept as one bucket per minute, so expiry drops a bucket instead of
 * rescanning trades. The window is quantized to minutes: a trade leaves the window when its minute is 1,440
 * minutes old. `last` survives an empty window.
 */
export class RollingStats {
  private buckets: Bucket[] = [];
  last: bigint | null = null;

  add(price: bigint, quantity: bigint, ts: number): void {
    // Engine time only moves forward; a trade stamped earlier than the newest bucket joins that bucket.
    const newest = this.buckets.at(-1);
    const minute = Math.max(Math.floor(ts / MINUTE), newest?.minute ?? 0);
    if (newest && newest.minute === minute) {
      if (price > newest.high) newest.high = price;
      if (price < newest.low) newest.low = price;
      newest.close = price;
      newest.volume += quantity;
      newest.trades += 1;
    } else {
      this.buckets.push({ minute, open: price, high: price, low: price, close: price, volume: quantity, trades: 1 });
    }
    this.last = price;
    this.expire(minute);
  }

  private expire(nowMinute: number): void {
    let drop = 0;
    while (drop < this.buckets.length && this.buckets[drop]!.minute <= nowMinute - WINDOW_MINUTES) drop += 1;
    if (drop > 0) this.buckets.splice(0, drop);
  }

  stats(now: number): WindowStats {
    this.expire(Math.floor(now / MINUTE));
    const first = this.buckets[0];
    if (!first) return { last: this.last, open: this.last, high: this.last, low: this.last, volume: 0n, trades: 0 };
    let high = first.high;
    let low = first.low;
    let volume = 0n;
    let trades = 0;
    for (const bucket of this.buckets) {
      if (bucket.high > high) high = bucket.high;
      if (bucket.low < low) low = bucket.low;
      volume += bucket.volume;
      trades += bucket.trades;
    }
    return { last: this.last, open: first.open, high, low, volume, trades };
  }

  toJSON(): StatsJson {
    return {
      last: this.last === null ? null : this.last.toString(),
      buckets: this.buckets.map((b) => [b.minute, b.open.toString(), b.high.toString(), b.low.toString(), b.close.toString(), b.volume.toString(), b.trades]),
    };
  }

  static fromJSON(data: StatsJson): RollingStats {
    const stats = new RollingStats();
    stats.last = data.last === null ? null : BigInt(data.last);
    stats.buckets = data.buckets.map(([minute, open, high, low, close, volume, trades]) => ({
      minute, open: BigInt(open), high: BigInt(high), low: BigInt(low), close: BigInt(close), volume: BigInt(volume), trades,
    }));
    return stats;
  }
}
