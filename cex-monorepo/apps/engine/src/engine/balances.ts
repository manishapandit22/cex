export interface LockRequest {
  orderId: string;
  userId: string;
  asset: string;
  amount: bigint;
}

export interface TradeSettlement {
  market: string;
  price: bigint;
  quantity: bigint;
  quoteAmount: bigint;
  makerOrderId: string;
  takerOrderId: string;
  makerUserId: string;
  takerUserId: string;
  takerSide: string;
}

/** The engine's view of money. Phase 7 replaces the stub with real balances, fees and settlement. */
export interface BalanceManager {
  /** Reserves funds for an order. Returns false when the user cannot afford it. */
  lockForOrder(request: LockRequest): boolean;
  /** Releases whatever is still locked for an order (cancel, reject, cancelled remainder). */
  releaseLock(orderId: string): void;
  settleTrade(trade: TradeSettlement): void;
}

export type BalanceCall =
  | { kind: 'lock'; request: LockRequest }
  | { kind: 'release'; orderId: string }
  | { kind: 'settle'; trade: TradeSettlement };

/** Approves every lock and moves no money. Optionally records calls so tests can inspect them. */
export class StubBalanceManager implements BalanceManager {
  readonly calls: BalanceCall[] = [];

  constructor(private readonly record = false) {}

  lockForOrder(request: LockRequest): boolean {
    if (this.record) this.calls.push({ kind: 'lock', request });
    return true;
  }

  releaseLock(orderId: string): void {
    if (this.record) this.calls.push({ kind: 'release', orderId });
  }

  settleTrade(trade: TradeSettlement): void {
    if (this.record) this.calls.push({ kind: 'settle', trade });
  }
}
