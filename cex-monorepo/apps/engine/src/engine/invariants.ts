import { Ledger } from './ledger.js';
import type { EngineState } from './state.js';

/**
 * Invariants 2, 3 and 12. Call between commands (never in the middle of one): conservation per asset,
 * no negative balance, and locks that match the open orders plus pending withdrawals. Throws on a break.
 */
export function checkInvariants(state: EngineState): void {
  if (!(state.balances instanceof Ledger)) return;
  state.balances.checkConservation();
  const open: string[] = [];
  for (const market of state.markets.values()) open.push(...market.book.index.keys());
  state.balances.checkLocks(open);
}
