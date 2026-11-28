import type { Redis } from 'ioredis';
import { KEY } from '@cex/types';
import type { MarketRow, TradingRepo } from './trading-repo.js';

/** Scaled amounts travel as strings, like every other money value. */
function toJson(market: MarketRow): string {
  return JSON.stringify({
    ...market, tickSize: market.tickSize.toString(), lotSize: market.lotSize.toString(), minNotional: market.minNotional.toString(),
  });
}

/**
 * Market settings in memory (for validating orders without a query per request) and in Redis at
 * `marketcfg:{symbol}` (for other processes). Postgres is the source; call refresh() after an admin change.
 */
export class MarketConfigCache {
  private markets = new Map<string, MarketRow>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly repo: TradingRepo, private readonly redis: Redis) {}

  async load(): Promise<void> {
    const rows = await this.repo.markets();
    const fresh = new Map(rows.map((row) => [row.symbol, row]));
    const pipeline = this.redis.pipeline();
    for (const row of rows) pipeline.set(KEY.marketCfg(row.symbol), toJson(row));
    for (const symbol of this.markets.keys()) if (!fresh.has(symbol)) pipeline.del(KEY.marketCfg(symbol));
    await pipeline.exec();
    this.markets = fresh;
  }

  /** Same as load(); named for the call sites that mean "something changed". */
  refresh(): Promise<void> {
    return this.load();
  }

  /** Reloads on an interval as a safety net for changes made by another process. */
  startAutoRefresh(everyMs: number, onError: (error: unknown) => void = () => undefined): void {
    this.timer = setInterval(() => void this.load().catch(onError), everyMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  get(symbol: string): MarketRow | undefined {
    return this.markets.get(symbol);
  }

  list(): MarketRow[] {
    return [...this.markets.values()].sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
  }
}
