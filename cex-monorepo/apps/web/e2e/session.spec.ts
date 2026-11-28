import { expect, test } from '@playwright/test';

/** Phase 15 smoke test: sign up, sign out, sign in, and a reload keeps the session. */
test('sign up, sign in, and the session survives a reload', async ({ page }) => {
  const email = `smoke-${Date.now()}@example.test`;
  const password = 'correct-horse-battery';

  await page.goto('/signup');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Confirm password').fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/trade$/);
  await expect(page.getByTestId('user-email')).toHaveText(email);

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/signin$/);

  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/trade$/);

  // The access token lives only in memory, so a reload proves the refresh cookie restores the session.
  await page.reload();
  await expect(page).toHaveURL(/\/trade$/);
  await expect(page.getByTestId('user-email')).toHaveText(email);
});

test('a signed-out visitor is sent to sign in and shown a readable error for wrong credentials', async ({ page }) => {
  await page.goto('/trade');
  await expect(page).toHaveURL(/\/signin\?next=%2Ftrade$/);
  await page.getByLabel('Email').fill('nobody@example.test');
  await page.getByLabel('Password').fill('not-the-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('not correct');
});
