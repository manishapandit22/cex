/**
 * NOT YET RUN. These drive the real UI against the full stack, which needs Docker:
 *   docker compose -f docker-compose.dev.yml up -d
 *   npm run db:migrate -w @cex/db && npm run db:seed -w @cex/db      (creates SOL_USDT and admin@cex.local)
 *   start the engine, db-worker, market-data, ws-server and gateway (npm start in each app)
 *   ADMIN_PASSWORD=<SEED_ADMIN_PASSWORD> npx playwright test            (from apps/web; also `npx playwright install chromium`)
 * The gateway sends the seeded markets to the engine when it starts, so SOL_USDT is open for trading.
 * Written against the markup of the pages, without a browser to try it in: expect small selector fixes.
 *
 * The seeded market takes prices to 0.01 and sizes to 0.01. A deposit may be at most DEV_DEPOSIT_MAX (1,000 in the
 * example settings) per asset per day, which is why amounts here stay below that.
 */
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

const PASSWORD = 'correct-horse-battery';
const ADMIN = { email: 'admin@cex.local', password: process.env.ADMIN_PASSWORD ?? '' };
const stamp = Date.now();

async function newPage(browser: Browser): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext();
  return { page: await context.newPage(), context };
}

async function signUp(page: Page, name: string): Promise<string> {
  const email = `${name}-${stamp}@example.test`;
  await page.goto('/signup');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Confirm password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/trade/);
  return email;
}

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/signin');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/\/signin/);
}

async function moveFunds(page: Page, kind: 'Deposit' | 'Withdraw', asset: string, amount: string): Promise<void> {
  await page.goto('/wallet');
  await page.getByRole('button', { name: kind, exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Asset').selectOption(asset);
  await dialog.getByLabel('Amount').fill(amount);
  await dialog.getByRole('button', { name: kind, exact: true }).click();
  await expect(dialog).toBeHidden();
}

const balanceRow = (page: Page, asset: string) => page.getByRole('region', { name: 'Balances' }).getByRole('row', { name: new RegExp(`^${asset}\\b`) });

async function place(page: Page, side: 'Buy' | 'Sell', fields: { price?: string; quantity?: string; spend?: string }): Promise<void> {
  await page.getByRole('tab', { name: side, exact: true }).click();
  if (fields.price !== undefined) {
    await page.getByRole('button', { name: 'Limit', exact: true }).click();
    await page.getByLabel('Price').fill(fields.price);
  } else {
    await page.getByRole('button', { name: 'Market', exact: true }).click();
  }
  if (fields.spend !== undefined) await page.getByLabel('Amount to spend').fill(fields.spend);
  if (fields.quantity !== undefined) await page.getByLabel('Quantity').fill(fields.quantity);
  await page.getByRole('button', { name: new RegExp(`^${side} SOL$`) }).click();
}

test.describe.configure({ mode: 'serial' });

test('sign up, deposit, limit order, cancel, market order, withdraw, and the admin approves', async ({ browser }) => {
  test.skip(!ADMIN.password, 'Set ADMIN_PASSWORD to the seeded admin password.');
  const trader = await newPage(browser);
  const maker = await newPage(browser);
  const admin = await newPage(browser);
  const email = await signUp(trader.page, 'trader');
  await signUp(maker.page, 'maker');

  // Money in.
  await moveFunds(trader.page, 'Deposit', 'USDT', '1000');
  await expect(balanceRow(trader.page, 'USDT')).toContainText('1,000');
  await moveFunds(maker.page, 'Deposit', 'SOL', '10');

  // A limit order rests, shows as open, and cancelling it unlocks the money.
  await trader.page.goto('/trade/SOL_USDT');
  await place(trader.page, 'Buy', { price: '100', quantity: '1' });
  await expect(trader.page.getByText('Order placed.')).toBeVisible();
  await trader.page.getByRole('tab', { name: /Open orders/ }).click();
  await expect(trader.page.getByRole('row', { name: /Buy.*Limit.*100\.00/ })).toBeVisible();
  await trader.page.getByRole('button', { name: /Cancel order/ }).click();
  await expect(trader.page.getByText('Order cancelled.')).toBeVisible();
  await expect(trader.page.getByText('You have no open orders.')).toBeVisible();
  await trader.page.getByRole('tab', { name: 'Balances' }).click();
  await expect(balanceRow(trader.page, 'USDT')).toContainText('1,000');

  // A market buy takes the maker's resting sell.
  await maker.page.goto('/trade/SOL_USDT');
  await place(maker.page, 'Sell', { price: '100', quantity: '1' });
  await expect(maker.page.getByText('Order placed.')).toBeVisible();
  await place(trader.page, 'Buy', { spend: '100' });
  await expect(trader.page.getByText('Order filled.')).toBeVisible();
  await trader.page.getByRole('tab', { name: 'Trade history' }).click();
  await expect(trader.page.getByRole('row', { name: /Buy.*taker.*100\.00/ })).toBeVisible();

  // A withdrawal request waits for an administrator.
  await moveFunds(trader.page, 'Withdraw', 'USDT', '10');
  await expect(trader.page.getByText('Withdrawal requested.')).toBeVisible();
  await expect(trader.page.getByRole('region', { name: 'History' }).getByRole('row', { name: /Withdrawal.*USDT.*pending/ })).toBeVisible();

  await signIn(admin.page, ADMIN.email, ADMIN.password);
  await admin.page.goto('/admin');
  const queued = admin.page.getByRole('region', { name: 'Pending withdrawals' }).getByRole('row', { name: new RegExp(email) });
  await expect(queued).toBeVisible();
  await queued.getByRole('button', { name: /Approve withdrawal/ }).click();
  await expect(admin.page.getByText('Withdrawal approved.')).toBeVisible();
  await expect(queued).toBeHidden();
  await expect(admin.page.getByRole('region', { name: 'Audit log' }).getByText(/withdrawal approve/i).first()).toBeVisible();

  await trader.page.goto('/wallet');
  await expect(trader.page.getByRole('region', { name: 'History' }).getByRole('row', { name: /Withdrawal.*USDT.*completed/ })).toBeVisible();
  await Promise.all([trader.context.close(), maker.context.close(), admin.context.close()]);
});

test('an admin halts a market and a trader sees it and cannot submit, then it resumes', async ({ browser }) => {
  test.skip(!ADMIN.password, 'Set ADMIN_PASSWORD to the seeded admin password.');
  const trader = await newPage(browser);
  const admin = await newPage(browser);
  await signUp(trader.page, 'halted');
  await trader.page.goto('/trade/SOL_USDT');
  await expect(trader.page.getByRole('button', { name: /^Buy SOL$/ })).toBeEnabled();

  await signIn(admin.page, ADMIN.email, ADMIN.password);
  await admin.page.goto('/admin');
  await admin.page.getByRole('button', { name: 'Halt SOL_USDT' }).click();
  await expect(admin.page.getByText('Market halted.')).toBeVisible();

  // The trader's page reads the market again on load.
  await trader.page.reload();
  await expect(trader.page.getByText(/Market halted/)).toBeVisible();
  await expect(trader.page.getByRole('button', { name: /^Buy SOL$/ })).toBeDisabled();

  await admin.page.getByRole('button', { name: 'Resume SOL_USDT' }).click();
  await expect(admin.page.getByText('Market resumed.')).toBeVisible();
  await trader.page.reload();
  await expect(trader.page.getByRole('button', { name: /^Buy SOL$/ })).toBeEnabled();
  await Promise.all([trader.context.close(), admin.context.close()]);
});

test('two traders see each other: a crossing order updates both screens', async ({ browser }) => {
  const a = await newPage(browser);
  const b = await newPage(browser);
  await signUp(a.page, 'cross-a');
  await signUp(b.page, 'cross-b');
  await moveFunds(a.page, 'Deposit', 'SOL', '5');
  await moveFunds(b.page, 'Deposit', 'USDT', '500');
  await a.page.goto('/trade/SOL_USDT');
  await b.page.goto('/trade/SOL_USDT');

  await place(a.page, 'Sell', { price: '123.45', quantity: '1' });
  // The resting order appears in the other trader's order book without a reload.
  await expect(b.page.getByTestId('asks').getByRole('button', { name: /Sell level at 123\.45/ })).toBeVisible();

  await place(b.page, 'Buy', { price: '123.45', quantity: '1' });
  await expect(b.page.getByText('Order filled.')).toBeVisible();
  await expect(a.page.getByTestId('asks').getByRole('button', { name: /Sell level at 123\.45/ })).toBeHidden();
  await expect(a.page.getByTestId('last-price')).toContainText('123.45');
  await expect(b.page.getByTestId('last-price')).toContainText('123.45');
  await Promise.all([a.context.close(), b.context.close()]);
});
