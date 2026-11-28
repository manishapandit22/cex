'use client';

import { cn } from '@/lib/cn';
import { useConnection } from '@/stores/connection';

/** Connected, reconnecting or stale (open but silent for 10 s). */
export function ConnectionBadge() {
  const status = useConnection((state) => state.status);
  const stale = useConnection((state) => state.stale);
  const view = stale
    ? { label: 'Stale', tone: 'bg-accent' }
    : status === 'open' ? { label: 'Connected', tone: 'bg-up' }
    : status === 'connecting' || status === 'reconnecting' ? { label: 'Reconnecting', tone: 'bg-accent' }
    : { label: 'Offline', tone: 'bg-down' };
  return (
    <span role="status" aria-label={`Connection: ${view.label}`} data-testid="connection" className="inline-flex items-center gap-1.5 text-xs text-muted">
      <span className={cn('h-2 w-2 rounded-full', view.tone)} aria-hidden />
      {view.label}
    </span>
  );
}
