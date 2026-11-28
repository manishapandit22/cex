import { create } from 'zustand';
import type { MarketDto, TickerSnapshot } from '@cex/types';
import { api } from '@/lib/client';

interface MarketState {
  markets: MarketDto[];
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
  /** Latest 24h ticker per symbol, from the ticker stream. */
  tickers: Record<string, TickerSnapshot>;
  load(): Promise<void>;
  setTicker(ticker: TickerSnapshot): void;
  get(symbol: string): MarketDto | undefined;
}

export const useMarket = create<MarketState>()((set, get) => ({
  markets: [],
  status: 'idle',
  error: null,
  tickers: {},
  async load() {
    set({ status: 'loading', error: null });
    try {
      set({ markets: (await api.markets()).markets, status: 'ready' });
    } catch (error) {
      set({ status: 'error', error: error instanceof Error ? error.message : 'Could not load markets.' });
    }
  },
  setTicker: (ticker) => set((state) => ({ tickers: { ...state.tickers, [ticker.market]: ticker } })),
  get: (symbol) => get().markets.find((market) => market.symbol === symbol),
}));
