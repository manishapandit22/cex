'use client';

import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '@/lib/cn';

export interface TabItem<T extends string> { id: T; label: ReactNode; }

interface TabsProps<T extends string> {
  items: TabItem<T>[];
  value: T;
  onChange(value: T): void;
  label: string;
  className?: string;
}

/** Tab strip with arrow-key navigation. The panel itself is the caller's: render what `value` says under it. */
export function Tabs<T extends string>({ items, value, onChange, label, className }: TabsProps<T>) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (event: KeyboardEvent, from: number): void => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = (from + step + items.length) % items.length;
    onChange(items[next]!.id);
    refs.current[next]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} className={cn('flex gap-1 border-b border-border', className)}>
      {items.map((item, index) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            ref={(element) => { refs.current[index] = element; }}
            role="tab"
            type="button"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(item.id)}
            onKeyDown={(event) => move(event, index)}
            className={cn('-mb-px border-b-2 px-3 py-2 text-sm', selected ? 'border-accent text-text' : 'border-transparent text-muted hover:text-text')}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
