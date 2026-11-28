'use client';

import type { ReactNode } from 'react';
import { AuthGuard } from '@/components/auth-guard';
import { SiteHeader } from '@/components/site-header';

/** Everything under (app) needs a session. */
export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <AuthGuard>
      <SiteHeader />
      {children}
    </AuthGuard>
  );
}
