'use client';

import { create } from 'zustand';
import { CheckCircle2, Info, XCircle } from 'lucide-react';
import { cn } from '@/lib/cn';

type Kind = 'success' | 'error' | 'info';
interface ToastItem { id: number; kind: Kind; message: string; }

interface ToastState {
  items: ToastItem[];
  push(kind: Kind, message: string): void;
  dismiss(id: number): void;
}

let next = 1;

export const useToasts = create<ToastState>()((set, get) => ({
  items: [],
  push(kind, message) {
    const id = next++;
    set({ items: [...get().items.slice(-3), { id, kind, message }] });
    setTimeout(() => get().dismiss(id), kind === 'error' ? 8000 : 4000);
  },
  dismiss: (id) => set({ items: get().items.filter((item) => item.id !== id) }),
}));

/** Call from anywhere: toast.success('Order placed'). */
export const toast = {
  success: (message: string) => useToasts.getState().push('success', message),
  error: (message: string) => useToasts.getState().push('error', message),
  info: (message: string) => useToasts.getState().push('info', message),
};

const icons = { success: CheckCircle2, error: XCircle, info: Info } as const;
const tones: Record<Kind, string> = { success: 'text-up', error: 'text-down', info: 'text-accent' };

/** Mount once, in the root layout. */
export function Toaster() {
  const items = useToasts((state) => state.items);
  const dismiss = useToasts((state) => state.dismiss);
  return (
    <div aria-live="polite" className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2">
      {items.map((item) => {
        const Icon = icons[item.kind];
        return (
          <div key={item.id} role={item.kind === 'error' ? 'alert' : 'status'} className="pointer-events-auto flex items-start gap-2 rounded-lg border border-border bg-surface p-3 text-sm shadow-lg">
            <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', tones[item.kind])} aria-hidden />
            <p className="flex-1">{item.message}</p>
            <button type="button" onClick={() => dismiss(item.id)} className="text-xs text-muted hover:text-text" aria-label="Dismiss">✕</button>
          </div>
        );
      })}
    </div>
  );
}
