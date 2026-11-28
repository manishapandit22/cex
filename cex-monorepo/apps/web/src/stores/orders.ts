import { create } from 'zustand';
import type { OrderDto, OrderUpdateFrame } from '@cex/types';
import { api } from '@/lib/client';

const OPEN = new Set(['NEW', 'OPEN', 'PARTIALLY_FILLED']);

/** The open-orders list after one orderUpdate: updated in place while open, removed once finished. Orders not in the list are left for the next REST read. */
export function applyOrderUpdate(open: OrderDto[], frame: OrderUpdateFrame): OrderDto[] {
  const index = open.findIndex((order) => order.orderId === frame.orderId);
  if (index === -1) return open;
  if (!OPEN.has(frame.status)) return open.filter((order) => order.orderId !== frame.orderId);
  return open.map((order, i) => (i === index ? { ...order, status: frame.status as OrderDto['status'], filledQuantity: frame.filledQuantity } : order));
}

interface OrdersState {
  open: OrderDto[];
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
  load(market?: string): Promise<void>;
  apply(frame: OrderUpdateFrame): void;
  clear(): void;
}

export const useOrders = create<OrdersState>()((set) => ({
  open: [],
  status: 'idle',
  error: null,
  async load(market) {
    set({ status: 'loading', error: null });
    try {
      set({ open: (await api.openOrders(market)).orders, status: 'ready' });
    } catch (error) {
      set({ status: 'error', error: error instanceof Error ? error.message : 'Could not load orders.' });
    }
  },
  apply: (frame) => set((state) => ({ open: applyOrderUpdate(state.open, frame) })),
  clear: () => set({ open: [], status: 'idle', error: null }),
}));
