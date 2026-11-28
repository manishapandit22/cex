'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Skeleton } from '@/components/ui/skeleton';
import { useMarket } from '@/stores/market';

/** /trade has no market of its own: it opens the first one. */
export default function TradeIndex() {
  const router = useRouter();
  const { markets, status, load } = useMarket();
  useEffect(() => { if (status === 'idle') void load(); }, [status, load]);
  useEffect(() => {
    const first = markets[0];
    if (first) router.replace(`/trade/${first.symbol}`);
  }, [markets, router]);

  if (status === 'ready' && markets.length === 0) {
    return <main className="mx-auto max-w-md p-6 text-center"><h1 className="text-lg font-semibold">No markets yet</h1><p className="text-sm text-muted">An administrator needs to create one.</p></main>;
  }
  if (status === 'error') {
    return <main className="mx-auto max-w-md p-6 text-center" role="alert"><p className="mb-3">Could not load markets.</p><button type="button" className="text-accent underline" onClick={() => void load()}>Retry</button></main>;
  }
  return <main className="mx-auto max-w-md space-y-3 p-6" aria-busy="true"><Skeleton className="h-6 w-1/2" /><Skeleton className="h-4 w-full" /></main>;
}
