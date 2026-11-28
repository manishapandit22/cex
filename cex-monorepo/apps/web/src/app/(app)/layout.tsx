'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AuthGuard } from '@/components/auth-guard';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { describeError } from '@/lib/messages';
import { useAuth } from '@/stores/auth';

function Header() {
  const router = useRouter();
  const email = useAuth((state) => state.email);
  const signOut = useAuth((state) => state.signOut);
  async function leave(): Promise<void> {
    try { await signOut(); } catch (error) { toast.error(describeError(error)); }
    router.replace('/signin');
  }
  return (
    <header className="flex items-center justify-between border-b border-border bg-surface px-4 py-2">
      <nav aria-label="Main" className="flex items-center gap-4 text-sm">
        <Link href="/trade" className="font-semibold text-accent">Kairos</Link>
        <Link href="/trade" className="text-muted hover:text-text">Trade</Link>
      </nav>
      <div className="flex items-center gap-3 text-sm">
        <span className="hidden text-muted sm:inline" data-testid="user-email">{email}</span>
        <Button variant="ghost" onClick={() => void leave()}>Sign out</Button>
      </div>
    </header>
  );
}

/** Everything under (app) needs a session. */
export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <AuthGuard>
      <Header />
      {children}
    </AuthGuard>
  );
}
