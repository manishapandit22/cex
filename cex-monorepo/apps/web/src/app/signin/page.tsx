import { Suspense } from 'react';
import type { Metadata } from 'next';
import { AuthForm } from '@/components/auth-form';

export const metadata: Metadata = { title: 'Sign in' };

export default function SignInPage() {
  // useSearchParams needs a Suspense boundary so the page can still be built ahead of time.
  return <Suspense><AuthForm mode="signin" /></Suspense>;
}
