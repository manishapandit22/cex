'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { describeError } from '@/lib/messages';
import { useAuth } from '@/stores/auth';

const links = [
  { href: '/', label: 'Markets', needsAuth: false },
  { href: '/trade', label: 'Trade', needsAuth: true },
  { href: '/wallet', label: 'Wallet', needsAuth: true },
  { href: '/orders', label: 'Orders', needsAuth: true },
];

/** The top bar on every page. Links that need a session are shown once signed in; Admin only to administrators. */
export function SiteHeader() {
  const router = useRouter();
  const pathname = usePathname();
  const status = useAuth((state) => state.status);
  const role = useAuth((state) => state.role);
  const email = useAuth((state) => state.email);
  const signOut = useAuth((state) => state.signOut);
  const signedIn = status === 'authenticated';

  async function leave(): Promise<void> {
    try { await signOut(); } catch (error) { toast.error(describeError(error)); }
    router.replace('/signin');
  }

  const active = (href: string): boolean => (href === '/' ? pathname === '/' : pathname.startsWith(href));
  const items = [...links.filter((link) => signedIn || !link.needsAuth), ...(role === 'ADMIN' ? [{ href: '/admin', label: 'Admin', needsAuth: true }] : [])];
  return (
    <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-4 py-2">
      <nav aria-label="Main" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        <Link href="/" className="font-semibold text-accent">Kairos</Link>
        {items.map((link) => (
          <Link key={link.href} href={link.href} aria-current={active(link.href) ? 'page' : undefined} className={cn('hover:text-text', active(link.href) ? 'text-text' : 'text-muted')}>{link.label}</Link>
        ))}
      </nav>
      <div className="flex items-center gap-3 text-sm">
        {signedIn ? (
          <>
            <span className="hidden text-muted sm:inline" data-testid="user-email">{email}</span>
            <Button variant="ghost" onClick={() => void leave()}>Sign out</Button>
          </>
        ) : status === 'anonymous' ? (
          <>
            <Link href="/signin" className="text-muted hover:text-text">Sign in</Link>
            <Link href="/signup" className="rounded bg-accent px-3 py-1.5 text-accent-text">Sign up</Link>
          </>
        ) : null}
      </div>
    </header>
  );
}
