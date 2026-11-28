'use client';

import { useEffect, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Skeleton } from '@/components/ui/skeleton';
import { useAuth } from '@/stores/auth';

/**
 * Wraps the pages that need a session. On load it asks for one using the refresh cookie, which is how a reload
 * keeps you signed in. Without one, it sends you to sign in and brings you back afterwards. `role` limits a page to one role.
 */
export function AuthGuard({ children, role }: { children: ReactNode; role?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const status = useAuth((state) => state.status);
  const userRole = useAuth((state) => state.role);
  const restore = useAuth((state) => state.restore);

  useEffect(() => { void restore(); }, [restore]);
  useEffect(() => {
    if (status === 'anonymous') router.replace(`/signin?next=${encodeURIComponent(pathname)}`);
  }, [status, pathname, router]);

  if (status !== 'authenticated') {
    return <div className="mx-auto mt-24 max-w-sm space-y-3 p-4" aria-busy="true" aria-label="Loading"><Skeleton className="h-6 w-1/2" /><Skeleton className="h-4 w-full" /></div>;
  }
  if (role && userRole !== role) {
    return <main className="mx-auto mt-24 max-w-sm p-4 text-center"><h1 className="text-lg font-semibold">Not allowed</h1><p className="text-sm text-muted">You do not have access to this page.</p></main>;
  }
  return <>{children}</>;
}
