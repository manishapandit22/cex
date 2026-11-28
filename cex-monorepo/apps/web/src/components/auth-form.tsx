'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { describeError } from '@/lib/messages';
import { signInForm, signUpForm, validate } from '@/lib/validation';
import { useAuth } from '@/stores/auth';

/** Where to go after signing in: the page they were sent from, if it is a path inside this app. */
export function safeNext(next: string | null): string {
  return next && next.startsWith('/') && !next.startsWith('//') && !next.includes('\\') ? next : '/trade';
}

export function AuthForm({ mode }: { mode: 'signin' | 'signup' }) {
  const router = useRouter();
  const next = safeNext(useSearchParams().get('next'));
  const signIn = useAuth((state) => state.signIn);
  const signUp = useAuth((state) => state.signUp);
  const [values, setValues] = useState({ email: '', password: '', confirm: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const signup = mode === 'signup';

  const set = (field: keyof typeof values) => (event: React.ChangeEvent<HTMLInputElement>): void => {
    setValues((current) => ({ ...current, [field]: event.target.value }));
    setErrors((current) => ({ ...current, [field]: '' }));
  };

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setFormError(null);
    const checked = validate(signup ? signUpForm : signInForm, values);
    if (!checked.ok) { setErrors(checked.errors); return; }
    setBusy(true);
    try {
      if (signup) await signUp(values.email.trim(), values.password);
      else await signIn(values.email.trim(), values.password);
      router.replace(next);
    } catch (error) {
      setFormError(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center gap-6 p-4">
      <header>
        <h1 className="text-2xl font-semibold">{signup ? 'Create your account' : 'Sign in'}</h1>
        <p className="text-sm text-muted">{signup ? 'Start trading on Kairos.' : 'Welcome back.'}</p>
      </header>
      <form onSubmit={submit} noValidate className="space-y-4">
        <Input label="Email" type="email" autoComplete="email" value={values.email} onChange={set('email')} error={errors.email} />
        <Input label="Password" type="password" autoComplete={signup ? 'new-password' : 'current-password'} value={values.password} onChange={set('password')} error={errors.password} />
        {signup && <Input label="Confirm password" type="password" autoComplete="new-password" value={values.confirm} onChange={set('confirm')} error={errors.confirm} />}
        {formError && <p role="alert" className="rounded border border-down/50 bg-down/10 p-2 text-sm text-down">{formError}</p>}
        <Button type="submit" loading={busy} className="w-full">{signup ? 'Create account' : 'Sign in'}</Button>
      </form>
      <p className="text-center text-sm text-muted">
        {signup ? 'Already have an account? ' : 'New here? '}
        <Link href={signup ? '/signin' : '/signup'} className="text-accent hover:underline">{signup ? 'Sign in' : 'Create an account'}</Link>
      </p>
    </main>
  );
}
