import { create } from 'zustand';
import type { BalanceDto, BalanceUpdateFrame } from '@cex/types';
import { api } from '@/lib/client';

interface BalancesState {
  byAsset: Record<string, BalanceDto>;
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
  /** Full read from REST: on first load, and again after a reconnect so nothing missed on the stream is lost. */
  load(): Promise<void>;
  /** One balanceUpdate frame: absolute values, so applying it is a plain replace. */
  apply(frame: BalanceUpdateFrame): void;
  clear(): void;
}

export const useBalances = create<BalancesState>()((set) => ({
  byAsset: {},
  status: 'idle',
  error: null,
  async load() {
    set({ status: 'loading', error: null });
    try {
      const { balances } = await api.balances();
      set({ byAsset: Object.fromEntries(balances.map((balance) => [balance.asset, balance])), status: 'ready' });
    } catch (error) {
      set({ status: 'error', error: error instanceof Error ? error.message : 'Could not load balances.' });
    }
  },
  apply: (frame) => set((state) => ({
    byAsset: { ...state.byAsset, [frame.asset]: { asset: frame.asset, available: frame.available, locked: frame.locked } },
  })),
  clear: () => set({ byAsset: {}, status: 'idle', error: null }),
}));
