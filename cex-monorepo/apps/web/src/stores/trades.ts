import { create } from 'zustand';
import type { PublicTradeDto, TradeFrame } from '@cex/types';

export const MAX_TRADES = 50;

/** Newest first, capped. Repeats of a trade already shown (same time, price, quantity and side) are not added twice. */
export function addTrade(list: PublicTradeDto[], trade: PublicTradeDto): PublicTradeDto[] {
  // The stream and the REST history name the same trade differently, so a match on the numbers counts as the same trade too.
  if (list.some((t) => t.tradeId === trade.tradeId || (t.time === trade.time && t.price === trade.price && t.quantity === trade.quantity && t.side === trade.side))) return list;
  return [trade, ...list].slice(0, MAX_TRADES);
}

/** A stream frame has no id; the time plus the numbers identify it well enough to drop a duplicate delivery. */
export const frameToTrade = (frame: TradeFrame): PublicTradeDto => ({
  tradeId: `${frame.t}:${frame.p}:${frame.q}:${frame.m ? 'S' : 'B'}`, price: frame.p, quantity: frame.q, side: frame.m ? 'SELL' : 'BUY', time: frame.t,
});

interface TradesState {
  trades: PublicTradeDto[];
  status: 'idle' | 'loading' | 'ready' | 'error';
  setHistory(trades: PublicTradeDto[]): void;
  push(frame: TradeFrame): void;
  reset(): void;
}

export const useTrades = create<TradesState>()((set) => ({
  trades: [],
  status: 'idle',
  setHistory: (trades) => set({ trades: trades.slice(0, MAX_TRADES), status: 'ready' }),
  push: (frame) => set((state) => ({ trades: addTrade(state.trades, frameToTrade(frame)) })),
  reset: () => set({ trades: [], status: 'idle' }),
}));
