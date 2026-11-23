export interface LockRequest {
  orderId: string;
  userId: string;
  asset: string;
  amount: bigint;
}

export interface TradeSettlement {
  market: string;
  baseAsset: string;
  quoteAsset: string;
  price: bigint;
  quantity: bigint;
  quoteAmount: bigint;
  makerOrderId: string;
  takerOrderId: string;
  makerUserId: string;
  takerUserId: string;
  takerSide: string;
  makerFeeBps: number;
  takerFeeBps: number;
  /** The taker's limit price, or null for a market order. Used for the price-improvement refund. */
  takerLimitPrice: bigint | null;
}

export type LedgerReason = 'DEPOSIT' | 'WITHDRAWAL' | 'TRADE' | 'FEE';

/** One change to a user's total holdings (available + locked). Moving funds between the two is not an entry. */
export interface LedgerEntry {
  delta: bigint;
  reason: LedgerReason;
  refId: string;
}

/** The final balance of one (user, asset) after a command, with what changed it. */
export interface BalanceChange {
  userId: string;
  asset: string;
  available: bigint;
  locked: bigint;
  entries: LedgerEntry[];
}

export type WithdrawalResult = 'OK' | 'DUPLICATE' | 'INSUFFICIENT_FUNDS' | 'UNKNOWN';

/** The engine's view of money. */
export interface BalanceManager {
  /** Reserves funds for an order. Returns false when the user cannot afford it. */
  lockForOrder(request: LockRequest): boolean;
  /** Releases whatever is still locked for an order. Does nothing when the order holds no lock. */
  releaseLock(orderId: string): void;
  settleTrade(trade: TradeSettlement): void;
  deposit(userId: string, asset: string, amount: bigint, refId: string): void;
  requestWithdrawal(userId: string, withdrawalId: string, asset: string, amount: bigint): WithdrawalResult;
  completeWithdrawal(withdrawalId: string): WithdrawalResult;
  rejectWithdrawal(withdrawalId: string): WithdrawalResult;
  /** Returns the balances that really changed since the last call, then forgets them. */
  drainChanges(): BalanceChange[];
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

  deposit(): void {}
  requestWithdrawal(): WithdrawalResult { return 'OK'; }
  completeWithdrawal(): WithdrawalResult { return 'OK'; }
  rejectWithdrawal(): WithdrawalResult { return 'OK'; }
  drainChanges(): BalanceChange[] { return []; }
}
