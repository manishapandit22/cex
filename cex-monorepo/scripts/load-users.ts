/**
 * NOT YET RUN (needs the stack from docker-compose.dev.yml, the engine and the DB worker running).
 *
 * Creates the users the k6 load script signs in as, and funds them. Sign-up through the API is limited to 5 per
 * minute per address, so this writes the users straight to Postgres and sends DEPOSIT commands to the engine.
 *
 *   npm run load:users -- --count 500 --usdt 1000000 --base 5000
 *
 * Users are `load-0000@load.test` ... with the password `correct-horse-battery` (or LOAD_PASSWORD). Their ids go to
 * load/users.json, which the k6 script reads to mint access tokens (sign-in is limited to 5 a minute per address, so
 * 500 users cannot sign in through the API from one machine). Safe to repeat: existing users are kept, and the deposits
 * use fixed ids so the engine's idempotency drops a repeat.
 */
import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { Redis } from 'ioredis';
import { loadConfig } from '@cex/config';
import { prisma } from '@cex/db';
import { STREAM, STREAM_FIELD, type Command } from '@cex/types';
import { toScaled } from '@cex/money';

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (process.argv[at + 1] ?? fallback);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const count = Number(arg('count', '500'));
  const usdt = toScaled(arg('usdt', '1000000')).toString();
  const base = toScaled(arg('base', '5000')).toString();
  const market = arg('market', 'SOL_USDT');
  const baseAsset = market.split('_')[0] as string;
  const password = process.env.LOAD_PASSWORD ?? 'correct-horse-battery';
  if (!Number.isInteger(count) || count <= 0) throw new Error('--count must be a positive whole number.');

  const hash = await argon2.hash(password, { type: argon2.argon2id }); // one hash for every user: they share a password
  const redis = new Redis(config.REDIS_URL);
  let created = 0;
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const email = `load-${String(i).padStart(4, '0')}@load.test`;
    const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    const id = existing?.id ?? (await prisma.user.create({ data: { email, passwordHash: hash } })).id;
    if (!existing) created += 1;
    ids.push(id);
    for (const [asset, amount] of [['USDT', usdt], [baseAsset, base]] as const) {
      const depositId = `load-${i}-${asset}`;
      const command: Command = { commandId: depositId, type: 'DEPOSIT', userId: id, ts: Date.now(), payload: { depositId, asset, amount } };
      await redis.xadd(STREAM.COMMANDS, '*', STREAM_FIELD, JSON.stringify(command));
    }
  }
  writeFileSync(new URL('../load/users.json', import.meta.url), JSON.stringify(ids));
  console.log(`Users: ${created} created, ${count - created} already there. ${count * 2} deposits queued for the engine (run id ${randomUUID().slice(0, 8)}).`);
  await redis.quit();
}

main().then(() => prisma.$disconnect()).catch(async (error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  await prisma.$disconnect();
  process.exit(1);
});
