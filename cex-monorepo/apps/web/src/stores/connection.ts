import { create } from 'zustand';
import type { WsStatus } from '@/lib/ws';

interface ConnectionState {
  status: WsStatus;
  /** True when the socket is open but nothing has arrived for the stale threshold (Section 8.3: 10 s). */
  stale: boolean;
  set(patch: Partial<Pick<ConnectionState, 'status' | 'stale'>>): void;
}

export const useConnection = create<ConnectionState>()((set) => ({
  status: 'idle',
  stale: false,
  set: (patch) => set(patch),
}));
