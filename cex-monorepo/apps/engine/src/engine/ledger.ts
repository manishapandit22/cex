import { calcFee, quoteAmount } from '@cex/money';
import type {
  BalanceChange, BalanceManager, LedgerEntry, LedgerReason, LockRequest, TradeSettlement, WithdrawalResult,
} from './balances.js';

export const DEFAULT_FEE_ACCOUNT = 'system:fees';

interface Account {
  available: bigint;
  locked: bigint;
}

interface OrderLock {
  userId: string;
  asset: string;
  remaining: bigint;
}

interface Withdrawal {
  userId: string;
  asset: string;
  amount: bigint;
}

interface Touch {
  before: Account;
  entries: LedgerEntry[];
}

export interface LedgerSnapshot {
  feeAccount: string;
  accounts: Array<[userId: string, asset: string, available: string, locked: string]>;
  orderLocks: Array<[orderId: string, userId: string, asset: string, remaining: string]>;
  withdrawals: Array<[withdrawalId: string, userId: string, asset: string, amount: string]>;
  deposited: Array<[asset: string, amount: string]>;
  withdrawn: Array<[asset: string, amount: string]>;
}

function add(map: Map<string, bigint>, key: string, amount: bigint): void {
  map.set(key, (map.get(key) ?? 0n) + amount);
}

/**
 * Real balances for the engine: available and locked per (user, asset), a lock record per open order,
 * pending withdrawals and the fee account. Every change goes through `apply`, which refuses a negative result.
 * Pure and deterministic: no clock, no I/O.
 */
export class Ledger implements BalanceManager {
  private readonly accounts = new Map<string, Map<string, Account>>();
  private readonly orderLocks = new Map<string, OrderLock>();
  private readonly withdrawals = new Map<string, Withdrawal>();
  private readonly deposited = new Map<string, bigint>();
  private readonly withdrawn = new Map<string, bigint>();
  private touched = new Map<string, Map<string, Touch>>();

  constructor(readonly feeAccount: string = DEFAULT_FEE_ACCOUNT) {}

  // ----- reads -----

  get(userId: string, asset: string): { available: bigint; locked: bigint } {
    const account = this.accounts.get(userId)?.get(asset);
    return { available: account?.available ?? 0n, locked: account?.locked ?? 0n };
  }

  lockedFor(orderId: string): bigint | undefined {
    return this.orderLocks.get(orderId)?.remaining;
  }

  // ----- primitives (Invariant 3: nothing may go negative) -----

  private apply(userId: string, asset: string, dAvailable: bigint, dLocked: bigint, entry?: LedgerEntry): void {
    let byAsset = this.accounts.get(userId);
    if (!byAsset) {
      byAsset = new Map();
      this.accounts.set(userId, byAsset);
    }
    let account = byAsset.get(asset);
    if (!account) {
      account = { available: 0n, locked: 0n };
      byAsset.set(asset, account);
    }
    const available = account.available + dAvailable;
    const locked = account.locked + dLocked;
    if (available < 0n || locked < 0n) {
      throw new Error(`Balance of ${userId}/${asset} would go negative (available ${available}, locked ${locked}).`);
    }
    let touches = this.touched.get(userId);
    if (!touches) {
      touches = new Map();
      this.touched.set(userId, touches);
    }
    let touch = touches.get(asset);
    if (!touch) {
      touch = { before: { available: account.available, locked: account.locked }, entries: [] };
      touches.set(asset, touch);
    }
    account.available = available;
    account.locked = locked;
    if (entry && entry.delta !== 0n) touch.entries.push(entry);
  }

  private positive(amount: bigint): bigint {
    if (amount < 0n) throw new Error('Amount cannot be negative.');
    return amount;
  }

  credit(userId: string, asset: string, amount: bigint, reason: LedgerReason, refId: string): void {
    this.apply(userId, asset, this.positive(amount), 0n, { delta: amount, reason, refId });
  }

  debit(userId: string, asset: string, amount: bigint, reason: LedgerReason, refId: string): void {
    this.apply(userId, asset, -this.positive(amount), 0n, { delta: -amount, reason, refId });
  }

  lock(userId: string, asset: string, amount: bigint): void {
    this.apply(userId, asset, -this.positive(amount), amount);
  }

  unlock(userId: string, asset: string, amount: bigint): void {
    this.apply(userId, asset, this.positive(amount), -amount);
  }

  /** Removes locked funds from the user's holdings (they were paid out or sent away). */
  consumeLock(userId: string, asset: string, amount: bigint, reason: LedgerReason, refId: string): void {
    this.apply(userId, asset, 0n, -this.positive(amount), { delta: -amount, reason, refId });
  }

  // ----- orders -----

  lockForOrder(request: LockRequest): boolean {
    if (this.orderLocks.has(request.orderId)) throw new Error(`Order ${request.orderId} already holds a lock.`);
    if (request.amount <= 0n) return false;
    if (this.get(request.userId, request.asset).available < request.amount) return false;
    this.lock(request.userId, request.asset, request.amount);
    this.orderLocks.set(request.orderId, { userId: request.userId, asset: request.asset, remaining: request.amount });
    return true;
  }

  releaseLock(orderId: string): void {
    const held = this.orderLocks.get(orderId);
    if (!held) return;
    if (held.remaining > 0n) this.unlock(held.userId, held.asset, held.remaining);
    this.orderLocks.delete(orderId);
  }

  private takeFromLock(orderId: string, amount: bigint): OrderLock {
    const held = this.orderLocks.get(orderId);
    if (!held) throw new Error(`Order ${orderId} holds no lock.`);
    if (amount > held.remaining) throw new Error(`Order ${orderId} needs ${amount} but only ${held.remaining} is locked.`);
    held.remaining -= amount;
    return held;
  }

  /**
   * Section 5.3. The buyer's lock is used at the buyer's limit price for the filled quantity; what the trade
   * really cost is paid and the difference (price improvement) goes back to available. A maker's limit price
   * is the trade price, so only a taker can have a refund. A market buy has no limit price: it pays what it spent.
   */
  settleTrade(trade: TradeSettlement): void {
    const buyerIsTaker = trade.takerSide === 'BUY';
    const buyerOrder = buyerIsTaker ? trade.takerOrderId : trade.makerOrderId;
    const sellerOrder = buyerIsTaker ? trade.makerOrderId : trade.takerOrderId;
    const buyer = buyerIsTaker ? trade.takerUserId : trade.makerUserId;
    const seller = buyerIsTaker ? trade.makerUserId : trade.takerUserId;
    const buyerFeeBps = buyerIsTaker ? trade.takerFeeBps : trade.makerFeeBps;
    const sellerFeeBps = buyerIsTaker ? trade.makerFeeBps : trade.takerFeeBps;
    const refId = `${trade.makerOrderId}:${trade.takerOrderId}`;
    const { baseAsset, quoteAsset, quantity } = trade;

    const limitPrice = buyerIsTaker ? trade.takerLimitPrice : trade.price;
    const reserved = limitPrice === null ? trade.quoteAmount : quoteAmount(limitPrice, quantity);
    if (reserved < trade.quoteAmount) throw new Error('A buyer cannot pay more than its limit price.');
    const buyerFee = calcFee(quantity, buyerFeeBps);
    const sellerFee = calcFee(trade.quoteAmount, sellerFeeBps);

    // Buyer pays quote from the lock, gets the improvement back, receives base minus the fee.
    this.takeFromLock(buyerOrder, reserved);
    this.consumeLock(buyer, quoteAsset, trade.quoteAmount, 'TRADE', refId);
    if (reserved > trade.quoteAmount) this.unlock(buyer, quoteAsset, reserved - trade.quoteAmount);
    this.credit(buyer, baseAsset, quantity, 'TRADE', refId);
    this.debit(buyer, baseAsset, buyerFee, 'FEE', refId);
    this.credit(this.feeAccount, baseAsset, buyerFee, 'FEE', refId);

    // Seller gives base from the lock, receives quote minus the fee.
    this.takeFromLock(sellerOrder, quantity);
    this.consumeLock(seller, baseAsset, quantity, 'TRADE', refId);
    this.credit(seller, quoteAsset, trade.quoteAmount, 'TRADE', refId);
    this.debit(seller, quoteAsset, sellerFee, 'FEE', refId);
    this.credit(this.feeAccount, quoteAsset, sellerFee, 'FEE', refId);
  }

  // ----- deposits and withdrawals (section 5.5) -----

  deposit(userId: string, asset: string, amount: bigint, refId: string): void {
    this.credit(userId, asset, amount, 'DEPOSIT', refId);
    add(this.deposited, asset, amount);
  }

  requestWithdrawal(userId: string, withdrawalId: string, asset: string, amount: bigint): WithdrawalResult {
    if (this.withdrawals.has(withdrawalId)) return 'DUPLICATE';
    if (amount <= 0n || this.get(userId, asset).available < amount) return 'INSUFFICIENT_FUNDS';
    this.lock(userId, asset, amount);
    this.withdrawals.set(withdrawalId, { userId, asset, amount });
    return 'OK';
  }

  completeWithdrawal(withdrawalId: string): WithdrawalResult {
    const pending = this.withdrawals.get(withdrawalId);
    if (!pending) return 'UNKNOWN';
    this.consumeLock(pending.userId, pending.asset, pending.amount, 'WITHDRAWAL', withdrawalId);
    add(this.withdrawn, pending.asset, pending.amount);
    this.withdrawals.delete(withdrawalId);
    return 'OK';
  }

  rejectWithdrawal(withdrawalId: string): WithdrawalResult {
    const pending = this.withdrawals.get(withdrawalId);
    if (!pending) return 'UNKNOWN';
    this.unlock(pending.userId, pending.asset, pending.amount);
    this.withdrawals.delete(withdrawalId);
    return 'OK';
  }

  // ----- events -----

  drainChanges(): BalanceChange[] {
    const changes: BalanceChange[] = [];
    for (const [userId, byAsset] of this.touched) {
      for (const [asset, touch] of byAsset) {
        const now = this.get(userId, asset);
        if (now.available === touch.before.available && now.locked === touch.before.locked && touch.entries.length === 0) continue;
        changes.push({ userId, asset, available: now.available, locked: now.locked, entries: touch.entries });
      }
    }
    this.touched = new Map();
    return changes;
  }

  // ----- invariants -----

  /** Invariant 2: per asset, all holdings (fee account included) equal deposits minus completed withdrawals. */
  checkConservation(): void {
    const totals = new Map<string, bigint>();
    for (const [userId, byAsset] of this.accounts) {
      for (const [asset, account] of byAsset) {
        if (account.available < 0n || account.locked < 0n) throw new Error(`Negative balance for ${userId}/${asset}.`);
        add(totals, asset, account.available + account.locked);
      }
    }
    const assets = new Set([...totals.keys(), ...this.deposited.keys(), ...this.withdrawn.keys()]);
    for (const asset of assets) {
      const held = totals.get(asset) ?? 0n;
      const expected = (this.deposited.get(asset) ?? 0n) - (this.withdrawn.get(asset) ?? 0n);
      if (held !== expected) throw new Error(`Conservation broken for ${asset}: holdings ${held}, deposits minus withdrawals ${expected}.`);
    }
  }

  /**
   * Invariant 12: a user's locked balance equals the locks of their open orders plus pending withdrawals,
   * and every open order holds a lock (and nothing else does). Call it between commands.
   */
  checkLocks(openOrderIds: Iterable<string>): void {
    const open = new Set(openOrderIds);
    const expected = new Map<string, Map<string, bigint>>();
    const addLocked = (userId: string, asset: string, amount: bigint): void => {
      let byAsset = expected.get(userId);
      if (!byAsset) {
        byAsset = new Map();
        expected.set(userId, byAsset);
      }
      add(byAsset, asset, amount);
    };
    for (const [orderId, held] of this.orderLocks) {
      if (!open.has(orderId)) throw new Error(`Order ${orderId} holds a lock but is not open.`);
      addLocked(held.userId, held.asset, held.remaining);
    }
    for (const orderId of open) {
      if (!this.orderLocks.has(orderId)) throw new Error(`Open order ${orderId} holds no lock.`);
    }
    for (const pending of this.withdrawals.values()) addLocked(pending.userId, pending.asset, pending.amount);
    for (const [userId, byAsset] of this.accounts) {
      for (const [asset, account] of byAsset) {
        const want = expected.get(userId)?.get(asset) ?? 0n;
        if (account.locked !== want) throw new Error(`Locked ${userId}/${asset} is ${account.locked}, but open orders and withdrawals need ${want}.`);
      }
    }
  }

  // ----- snapshot -----

  snapshot(): LedgerSnapshot {
    const accounts: LedgerSnapshot['accounts'] = [];
    for (const [userId, byAsset] of this.accounts) {
      for (const [asset, account] of byAsset) accounts.push([userId, asset, account.available.toString(), account.locked.toString()]);
    }
    return {
      feeAccount: this.feeAccount,
      accounts,
      orderLocks: [...this.orderLocks].map(([id, held]) => [id, held.userId, held.asset, held.remaining.toString()]),
      withdrawals: [...this.withdrawals].map(([id, w]) => [id, w.userId, w.asset, w.amount.toString()]),
      deposited: [...this.deposited].map(([asset, amount]) => [asset, amount.toString()]),
      withdrawn: [...this.withdrawn].map(([asset, amount]) => [asset, amount.toString()]),
    };
  }

  static restore(snapshot: LedgerSnapshot): Ledger {
    const ledger = new Ledger(snapshot.feeAccount);
    for (const [userId, asset, available, locked] of snapshot.accounts) {
      let byAsset = ledger.accounts.get(userId);
      if (!byAsset) {
        byAsset = new Map();
        ledger.accounts.set(userId, byAsset);
      }
      byAsset.set(asset, { available: BigInt(available), locked: BigInt(locked) });
    }
    for (const [id, userId, asset, remaining] of snapshot.orderLocks) ledger.orderLocks.set(id, { userId, asset, remaining: BigInt(remaining) });
    for (const [id, userId, asset, amount] of snapshot.withdrawals) ledger.withdrawals.set(id, { userId, asset, amount: BigInt(amount) });
    for (const [asset, amount] of snapshot.deposited) ledger.deposited.set(asset, BigInt(amount));
    for (const [asset, amount] of snapshot.withdrawn) ledger.withdrawn.set(asset, BigInt(amount));
    return ledger;
  }
}
