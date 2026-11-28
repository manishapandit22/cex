'use client';

import { useEffect } from 'react';
import { MarketsList } from '@/components/markets-list';
import { SiteHeader } from '@/components/site-header';
import { useAuth } from '@/stores/auth';

/** The landing page: public, with the live markets table. A reload quietly restores a session if there is one. */
export default function Home() {
  const restore = useAuth((state) => state.restore);
  useEffect(() => { void restore(); }, [restore]);
  return (
    <>
      <SiteHeader />
      <main className="mx-auto max-w-5xl space-y-6 p-4">
        <header className="space-y-1 pt-4">
          <h1 className="text-2xl font-semibold">Markets</h1>
          <p className="text-sm text-muted">Live prices across every pair. Pick one to trade.</p>
        </header>
        <MarketsList />
      </main>
    </>
  );
}
