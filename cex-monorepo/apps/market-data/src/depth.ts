export type Levels = [price: string, quantity: string][];
export interface DepthJson { bids: Levels; asks: Levels; }

/** One market's levels: price to total quantity. A level with quantity 0 does not exist. */
export class DepthBook {
  readonly bids = new Map<bigint, bigint>();
  readonly asks = new Map<bigint, bigint>();

  apply(side: 'BUY' | 'SELL', price: bigint, quantity: bigint): void {
    const levels = side === 'BUY' ? this.bids : this.asks;
    if (quantity === 0n) levels.delete(price);
    else levels.set(price, quantity);
  }

  /** Best `n` levels per side: bids from the highest price down, asks from the lowest up. */
  top(n: number): DepthJson {
    const pick = (levels: Map<bigint, bigint>, bestFirst: (a: bigint, b: bigint) => number): Levels =>
      [...levels].sort(([a], [b]) => bestFirst(a, b)).slice(0, n).map(([price, quantity]): [string, string] => [price.toString(), quantity.toString()]);
    return {
      bids: pick(this.bids, (a, b) => (a < b ? 1 : a > b ? -1 : 0)),
      asks: pick(this.asks, (a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    };
  }

  toJSON(): DepthJson {
    const dump = (levels: Map<bigint, bigint>): Levels => [...levels].map(([p, q]): [string, string] => [p.toString(), q.toString()]);
    return { bids: dump(this.bids), asks: dump(this.asks) };
  }

  static fromJSON(data: DepthJson): DepthBook {
    const book = new DepthBook();
    for (const [p, q] of data.bids) book.bids.set(BigInt(p), BigInt(q));
    for (const [p, q] of data.asks) book.asks.set(BigInt(p), BigInt(q));
    return book;
  }
}
