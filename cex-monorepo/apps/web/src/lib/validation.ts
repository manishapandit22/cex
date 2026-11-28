import { z } from 'zod';

/** The gateway's own rules (email shape, password length), applied before the request so mistakes show up as you type. */
const email = z.string().trim().min(1, 'Enter your email.').email('Enter a valid email address.').max(254, 'That email is too long.');
const password = z.string().min(10, 'Use at least 10 characters.').max(256, 'That password is too long.');

export const signInForm = z.object({ email, password: z.string().min(1, 'Enter your password.') });

export const signUpForm = z.object({ email, password, confirm: z.string() })
  .superRefine((value, context) => {
    if (value.password !== value.confirm) context.addIssue({ code: z.ZodIssueCode.custom, message: 'The passwords do not match.', path: ['confirm'] });
    if (value.email.trim().toLowerCase() === value.password.toLowerCase()) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'The password must not be your email.', path: ['password'] });
    }
  });

export type FieldErrors<T extends string> = Partial<Record<T, string>>;

/** The first message for each field, or null when the input is valid. */
export function validate<S extends z.ZodTypeAny>(schema: S, input: unknown): { ok: true; value: z.infer<S> } | { ok: false; errors: Record<string, string> } {
  const result = schema.safeParse(input);
  if (result.success) return { ok: true, value: result.data };
  const errors: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const key = String(issue.path[0] ?? 'form');
    errors[key] ??= issue.message;
  }
  return { ok: false, errors };
}
