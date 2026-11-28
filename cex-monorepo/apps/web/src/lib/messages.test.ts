import { describe, expect, it } from 'vitest';
import { RejectCode } from '@cex/types';
import { ApiError } from './api';
import { describeError, REJECT_MESSAGES } from './messages';
import { signInForm, signUpForm, validate } from './validation';

describe('rejection messages', () => {
  it('has a readable message for every code in Section 5.6', () => {
    for (const code of Object.values(RejectCode)) {
      const message = REJECT_MESSAGES[code];
      expect(message, code).toBeTruthy();
      expect(message, code).not.toMatch(/[A-Z]{2,}_[A-Z]{2,}/); // not a raw code
      expect(message.endsWith('.'), code).toBe(true);
    }
  });
});

describe('describeError', () => {
  it('maps engine rejections and gateway codes to plain sentences', () => {
    expect(describeError(new ApiError(422, 'INVALID_TICK', 'x'))).toBe(REJECT_MESSAGES[RejectCode.INVALID_TICK]);
    expect(describeError(new ApiError(429, 'RATE_LIMITED', 'x'))).toMatch(/Too many requests/);
    expect(describeError(new ApiError(401, 'INVALID_CREDENTIALS', 'x'))).toMatch(/not correct/);
  });

  it('never returns an empty message, and hides server errors behind a generic one', () => {
    expect(describeError(new ApiError(500, 'INTERNAL_ERROR', 'stack trace here'))).toBe('Something went wrong on our side. Try again.');
    expect(describeError(new ApiError(404, 'NOPE', ''))).toBe('The request failed.');
    expect(describeError(new TypeError('Failed to fetch'))).toMatch(/Cannot reach the server/);
    expect(describeError('boom')).toBe('Something went wrong. Try again.');
    expect(describeError(undefined)).not.toBe('');
  });
});

describe('forms', () => {
  it('validates sign-in and reports one message per field', () => {
    expect(validate(signInForm, { email: ' a@b.co ', password: 'x' })).toEqual({ ok: true, value: { email: 'a@b.co', password: 'x' } });
    const bad = validate(signInForm, { email: 'nope', password: '' });
    expect(bad).toEqual({ ok: false, errors: { email: 'Enter a valid email address.', password: 'Enter your password.' } });
  });

  it('validates sign-up: length, confirmation, and password not equal to email', () => {
    expect(validate(signUpForm, { email: 'a@b.co', password: 'correct-horse-battery', confirm: 'correct-horse-battery' }).ok).toBe(true);
    expect(validate(signUpForm, { email: 'a@b.co', password: 'short', confirm: 'short' })).toMatchObject({ ok: false, errors: { password: 'Use at least 10 characters.' } });
    expect(validate(signUpForm, { email: 'a@b.co', password: 'correct-horse-battery', confirm: 'different-one-here' })).toMatchObject({ ok: false, errors: { confirm: 'The passwords do not match.' } });
    expect(validate(signUpForm, { email: 'same-address@b.co', password: 'same-address@b.co', confirm: 'same-address@b.co' })).toMatchObject({ ok: false, errors: { password: 'The password must not be your email.' } });
  });
});
