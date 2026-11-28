import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Command } from '@cex/types';
import { createState, Ledger, processCommand, type EngineState } from '../engine/index.js';
import { amt, createRng, SYMBOL } from '../test-utils/harness.js';
import { Persistence, recoverState, restoreState, serializeState, stateHash } from './index.js';
import { journalName } from './journal.js';

const USERS = ['u0', 'u1', 'u2', 'u3', 'u4'];
const T0 = 1_700_000_000_000;

/** A seeded script of commands: market setup, deposits, then orders, cancels and withdrawals. */
function script(seed: number, length: number): Command[] {
  const rng = createRng(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(rng() * items.length)]!;
  const commands: Command[] = [];
  const placed: Array<{ id: string; user: string }> = [];
  const push = (type: Command['type'], payload: Command['payload'], userId?: string, commandId?: string): void => {
    const index = commands.length;
    commands.push({ commandId: commandId ?? `c${index}`, type, ts: T0 + index, payload, ...(userId ? { userId } : {}) });
  };
  push('MARKET_CONFIG', {
    symbol: SYMBOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'),
    minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE',
  });
  for (const user of USERS) {
    push('DEPOSIT', { userId: user, asset: 'USDT', amount: amt('1000000') }, user);
    push('DEPOSIT', { userId: user, asset: 'SOL', amount: amt('10000') }, user);
  }
  while (commands.length < length) {
    const roll = rng();
    const user = pick(USERS);
    const id = `o${commands.length}`;
    const price = amt((99 + Math.floor(rng() * 21) / 10).toFixed(2));
    const quantity = amt((1 + Math.floor(rng() * 4)).toString());
    if (roll < 0.6) {
      placed.push({ id, user });
      push('PLACE_ORDER', { orderId: id, market: SYMBOL, side: rng() < 0.5 ? 'BUY' : 'SELL', type: 'LIMIT', price, quantity }, user);
    } else if (roll < 0.7) {
      placed.push({ id, user });
      push('PLACE_ORDER', { orderId: id, market: SYMBOL, side: 'BUY', type: 'MARKET', quoteQuantity: amt('200') }, user);
    } else if (roll < 0.93 && placed.length > 0) {
      const target = pick(placed);
      push('CANCEL_ORDER', { orderId: target.id, market: SYMBOL }, target.user);
    } else if (roll < 0.97 && commands.length > 1) {
      // Same commandId again: the idempotency window must survive a restart.
      const again = commands[commands.length - 1]!;
      commands.push({ ...again, ts: T0 + commands.length });
    } else {
      push('WITHDRAW_REQUEST', { withdrawalId: `w${commands.length}`, userId: user, asset: 'USDT', amount: amt('5') }, user);
    }
  }
  return commands;
}

/** What the runner does for one command: journal, process, commit. */
function apply(persistence: Persistence | null, state: EngineState, command: Command, index: number): void {
  const now = T0 + index;
  const context = persistence?.record(state, command, `${index + 1}-0`, now) ?? { engineSeq: state.seq + 1n, now };
  processCommand(state, command, context);
  persistence?.commit(state);
}

function reference(commands: Command[], count: number): EngineState {
  const state = createState();
  commands.slice(0, count).forEach((command, index) => apply(null, state, command, index));
  return state;
}

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-persist-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const open = (extra: Partial<Parameters<typeof Persistence.open>[0]> = {}) =>
  Persistence.open({ dir, fsync: 1_000_000, snapshotEveryN: 40, snapshotEveryMs: 1e12, assertInvariants: true, ...extra });

const lastSegment = (): string => path.join(dir, fs.readdirSync(dir).filter((name) => name.startsWith('journal-')).sort().at(-1)!);

describe('state codec', () => {
  it('round-trips a populated state without changing its hash, and the copy keeps behaving identically', () => {
    const commands = script(1, 400);
    const original = reference(commands, 300);
    const copy = restoreState(JSON.parse(JSON.stringify(serializeState(original))) as ReturnType<typeof serializeState>);
    expect(stateHash(copy)).toBe(stateHash(original));
    expect(original.markets.get(SYMBOL)!.book.size).toBeGreaterThan(0);
    commands.slice(300).forEach((command, index) => {
      apply(null, original, command, 300 + index);
      apply(null, copy, command, 300 + index);
    });
    expect(stateHash(copy)).toBe(stateHash(original));
  });
});

describe('journal and recovery', () => {
  it('recovers a clean shutdown exactly, from a snapshot plus the journal after it', async () => {
    const commands = script(2, 200);
    const first = await open();
    commands.forEach((command, index) => apply(first.persistence, first.state, command, index));
    const expected = stateHash(first.state);
    first.persistence.close();

    const second = await open();
    expect(second.report.snapshotN).not.toBeNull();
    expect(second.report.replayed).toBeLessThan(40);
    expect(stateHash(second.state)).toBe(expected);
    expect(second.report.n).toBe(200);
    expect(second.report.lastStreamId).toBe('200-0');
    second.persistence.close();
  });

  it('truncates a torn last record and keeps everything before it', async () => {
    const commands = script(3, 60);
    const first = await open({ snapshotEveryN: 1000 });
    commands.forEach((command, index) => apply(first.persistence, first.state, command, index));
    first.persistence.close();
    const file = lastSegment();
    const size = fs.statSync(file).size;
    fs.appendFileSync(file, '0badc0de\t{"n":61,"seq":"9","stre');

    const second = await open({ snapshotEveryN: 1000 });
    expect(second.report.truncatedBytes).toBeGreaterThan(0);
    expect(fs.statSync(file).size).toBe(size);
    expect(stateHash(second.state)).toBe(stateHash(reference(commands, 60)));
    second.persistence.close();
  });

  it('read-only recovery reaches the same state without touching a single file', async () => {
    const commands = script(8, 90);
    const first = await open({ snapshotEveryN: 1000 });
    commands.forEach((command, index) => apply(first.persistence, first.state, command, index));
    first.persistence.close();
    const file = lastSegment();
    fs.appendFileSync(file, 'deadbeef\t{"n":91,"seq":"1","stre'); // a record being written right now
    fs.writeFileSync(path.join(dir, 'snapshot-000000000999.tmp'), 'half a snapshot');
    const before = fs.readdirSync(dir).sort().map((name) => [name, fs.statSync(path.join(dir, name)).size]);

    const { state, report } = recoverState(dir, false, undefined, true);
    expect(stateHash(state)).toBe(stateHash(reference(commands, 90)));
    expect(report.truncatedBytes).toBeGreaterThan(0); // it noticed the tail
    expect(fs.readdirSync(dir).sort().map((name) => [name, fs.statSync(path.join(dir, name)).size])).toEqual(before); // and left it
    expect(() => recoverState(path.join(dir, 'missing'), false, undefined, true)).toThrow(/does not exist/);
    expect(fs.existsSync(path.join(dir, 'missing'))).toBe(false); // read-only does not even create the directory

    // The normal path still repairs.
    recoverState(dir);
    expect(fs.existsSync(path.join(dir, 'snapshot-000000000999.tmp'))).toBe(false);
  });

  it('stops at a record whose CRC fails, even when complete lines follow it', async () => {
    const commands = script(4, 50);
    const first = await open({ snapshotEveryN: 1000 });
    commands.forEach((command, index) => apply(first.persistence, first.state, command, index));
    first.persistence.close();
    const file = lastSegment();
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines[30] = lines[30]!.replace(/"commandId":"c(\d+)"/, '"commandId":"x$1"');
    fs.writeFileSync(file, lines.join('\n'));

    const second = await open({ snapshotEveryN: 1000 });
    expect(second.report.n).toBe(30);
    expect(stateHash(second.state)).toBe(stateHash(reference(commands, 30)));
    second.persistence.close();
  });

  it('refuses to start when a segment other than the last is corrupt', async () => {
    const commands = script(5, 120);
    const first = await open({ snapshotEveryN: 1000, keepSnapshots: 10 });
    commands.slice(0, 60).forEach((command, index) => apply(first.persistence, first.state, command, index));
    first.persistence.snapshotNow(first.state);
    commands.slice(60).forEach((command, index) => apply(first.persistence, first.state, command, 60 + index));
    first.persistence.close();
    for (const name of fs.readdirSync(dir)) if (name.startsWith('snapshot-')) fs.rmSync(path.join(dir, name));
    const early = path.join(dir, journalName(1));
    fs.appendFileSync(early, 'garbage without newline');
    await expect(open()).rejects.toThrow(/corrupt/);
  });

  it('writes snapshots atomically, keeps three, and falls back to an older one when the newest is damaged', async () => {
    const commands = script(6, 250);
    const first = await open();
    commands.forEach((command, index) => apply(first.persistence, first.state, command, index));
    const expected = stateHash(first.state);
    first.persistence.close();

    const snapshots = fs.readdirSync(dir).filter((name) => name.startsWith('snapshot-')).sort();
    expect(snapshots).toHaveLength(3);
    expect(fs.readdirSync(dir).some((name) => name.endsWith('.tmp'))).toBe(false);
    const newest = path.join(dir, snapshots.at(-1)!);
    fs.writeFileSync(newest, fs.readFileSync(newest, 'utf8').slice(0, 100));

    const second = await open();
    expect(second.report.skippedSnapshots).toEqual([snapshots.at(-1)]);
    expect(stateHash(second.state)).toBe(expected);
    second.persistence.close();
  });

  it('seeds once when there is nothing on disk, and never again afterwards', async () => {
    let seeded = 0;
    const seed = async (): Promise<EngineState> => {
      seeded += 1;
      const state = createState();
      (state.balances as Ledger).deposit('u0', 'USDT', 5n, 'seed');
      return state;
    };
    const first = await open({ seed });
    expect((first.state.balances as Ledger).get('u0', 'USDT').available).toBe(5n);
    first.persistence.close();
    const second = await open({ seed });
    expect(seeded).toBe(1);
    expect((second.state.balances as Ledger).get('u0', 'USDT').available).toBe(5n);
    second.persistence.close();
  });

  it('crash test: 50 random crashes, each recovering the exact state of an uninterrupted engine, losing no acknowledged command', async () => {
    const total = 260;
    const commands = script(77, total);
    const rng = createRng(2026);
    for (let run = 0; run < 50; run += 1) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      const crashAt = 1 + Math.floor(rng() * (total - 1));
      const first = await open({ snapshotEveryN: 25 + Math.floor(rng() * 40) });
      commands.slice(0, crashAt).forEach((command, index) => apply(first.persistence, first.state, command, index));
      // kill -9: nothing is closed gracefully, and the process may die in the middle of a record.
      first.persistence.close();
      if (rng() < 0.5) fs.appendFileSync(lastSegment(), '12345678\t{"n":999999,"seq":"1"');

      const second = await open({ snapshotEveryN: 25 + Math.floor(rng() * 40) });
      expect(stateHash(second.state), `hash after crash ${run} at ${crashAt}`).toBe(stateHash(reference(commands, crashAt)));
      for (let index = 0; index < crashAt; index += 1) {
        expect(second.state.idempotency.has(`cmd:${commands[index]!.commandId}`), `command ${index} lost in run ${run}`).toBe(true);
      }
      commands.slice(crashAt).forEach((command, index) => apply(second.persistence, second.state, command, crashAt + index));
      expect(stateHash(second.state), `hash at end of run ${run}`).toBe(stateHash(reference(commands, total)));
      second.persistence.close();
      expect(stateHash(recoverState(dir).state)).toBe(stateHash(second.state));
    }
  }, 300_000);
});

describe.skipIf(!process.env.RECOVERY_BENCH)('recovery time', () => {
  it('replays 1,000,000 commands in under 60 seconds', async () => {
    const commands = script(9, 1000);
    const first = await open({ snapshotEveryN: 10_000_000 });
    const state = first.state;
    for (let index = 0; index < 1_000_000; index += 1) {
      const base = commands[index % commands.length]!;
      apply(first.persistence, state, { ...base, commandId: `b${index}`, payload: { ...base.payload, orderId: `b${index}` } }, index);
    }
    first.persistence.close();
    const started = Date.now();
    const second = await open({ snapshotEveryN: 10_000_000, assertInvariants: false });
    const seconds = (Date.now() - started) / 1000;
    console.log(`recovered ${second.report.replayed} commands in ${seconds}s`);
    expect(seconds).toBeLessThan(60);
    second.persistence.close();
  }, 600_000);
});
