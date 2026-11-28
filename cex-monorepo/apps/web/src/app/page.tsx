'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Skeleton } from '@/components/ui/skeleton';
import { useAuth } from '@/stores/auth';

/** The landing page arrives with Phase 17; until then `/` sends people where they need to go. */
export default function Home() {
  const router = useRouter();
  const status = useAuth((state) => state.status);
  const restore = useAuth((state) => state.restore);

  useEffect(() => { void restore(); }, [restore]);
  useEffect(() => {
    if (status === 'authenticated') router.replace('/trade');
    if (status === 'anonymous') router.replace('/signin');
  }, [status, router]);

  return <main className="mx-auto mt-24 max-w-sm space-y-3 p-4" aria-busy="true"><Skeleton className="h-6 w-1/2" /><Skeleton className="h-4 w-full" /></main>;
}
