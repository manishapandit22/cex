import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Command } from '@cex/types';
import { Ledger, processCommand, type EngineState } from '../engine/index.js';
import { amt, createRng, SYMBOL } from '../test-utils/harness.js';
import { backupEngineData, listBackups, restoreEngineData, uploadBackup, verifyBackup } from './backup.js';
import { Persistence, recoverState, stateHash } from './index.js';

const T0 = 1_700_000_000_000;

/** Market, funded users, then crossing orders and cancels: enough to leave balances, open orders and trades behind. */
function script(seed: number, length: number): Command[] {
  const rng = createRng(seed);
  const commands: Command[] = [];
  const push = (type: Command['type'], payload: Command['payload'], userId?: string): void => {
    commands.push({ commandId: `c${commands.length}`, type, ts: T0 + commands.length, payload, ...(userId ? { userId } : {}) });
  };
  push('MARKET_CONFIG', { symbol: SYMBOL, baseAsset: 'SOL', quoteAsset: 'USDT', tickSize: amt('0.01'), lotSize: amt('0.001'), minNotional: amt('1'), makerFeeBps: '8', takerFeeBps: '10', status: 'ACTIVE' });
  for (const user of ['a', 'b', 'c']) {
    push('DEPOSIT', { asset: 'USDT', amount: amt('100000') }, user);
    push('DEPOSIT', { asset: 'SOL', amount: amt('1000') }, user);
  }
  const placed: Array<{ id: string; user: string }> = [];
  while (commands.length < length) {
    const user = ['a', 'b', 'c'][Math.floor(rng() * 3)]!;
    const id = `o${commands.length}`;
    if (rng() < 0.75 || placed.length === 0) {
      placed.push({ id, user });
      push('PLACE_ORDER', { orderId: id, market: SYMBOL, side: rng() < 0.5 ? 'BUY' : 'SELL', type: 'LIMIT', price: amt((99 + Math.floor(rng() * 21) / 10).toFixed(2)), quantity: amt(String(1 + Math.floor(rng() * 4))) }, user);
    } else {
      const target = placed[Math.floor(rng() * placed.length)]!;
      push('CANCEL_ORDER', { orderId: target.id, market: SYMBOL }, target.user);
    }
  }
  return commands;
}

let root: string;
let data: string;
let backups: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-backup-'));
  data = path.join(root, 'data');
  backups = path.join(root, 'backups');
  fs.mkdirSync(data);
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

async function run(commands: Command[], from = 0): Promise<{ persistence: Persistence; state: EngineState }> {
  const { persistence, state } = await Persistence.open({ dir: data, fsync: 1_000_000, snapshotEveryN: 80, snapshotEveryMs: 1e12, assertInvariants: true });
  commands.slice(from).forEach((command, i) => {
    const context = persistence.record(state, command, `${from + i + 1}-0`, T0 + from + i);
    processCommand(state, command, context);
    persistence.commit(state);
  });
  return { persistence, state };
}

describe('the restore drill', () => {
  it('survives losing the data directory: restore from the backup gives back the exact state, and it adds up', async () => {
    const commands = script(1, 400);
    const { persistence, state } = await run(commands);
    const before = stateHash(state);
    const balances = JSON.stringify((state.balances as Ledger).snapshot());
    persistence.close();

    const { path: backup, manifest } = backupEngineData(data, backups, { now: () => new Date('2026-01-01T00:15:00Z') });
    expect(manifest.newestSnapshot).toMatch(/^snapshot-\d{12}\.json$/);
    expect(manifest.journalSegments).toBeGreaterThan(0);
    expect(path.basename(backup)).toBe('engine-2026-01-01T00-15-00-000Z');

    fs.rmSync(data, { recursive: true, force: true }); // the disk is gone
    const { report } = restoreEngineData(backup, data);
    expect(report.stateHash).toBe(before);
    expect(report.n).toBe(400);
    const recovered = recoverState(data).state;
    expect(JSON.stringify((recovered.balances as Ledger).snapshot())).toBe(balances); // balances match to the unit
    expect(() => (recovered.balances as Ledger).checkConservation()).not.toThrow();
  });

  it('a backup is a moment: commands after it are not in it, and the engine can carry on from the restore', async () => {
    const commands = script(2, 500);
    const first = await run(commands.slice(0, 300));
    const atBackup = stateHash(first.state);
    first.persistence.close();
    const { path: backup } = backupEngineData(data, backups);

    const more = await run(commands, 300); // the engine keeps going after the backup
    const later = stateHash(more.state);
    more.persistence.close();
    expect(later).not.toBe(atBackup);

    fs.rmSync(data, { recursive: true, force: true });
    const { report } = restoreEngineData(backup, data);
    expect(report.stateHash).toBe(atBackup);
    // Replay the commands the backup missed on top of the restored directory: the engine reaches the same state as before.
    const resumed = await run(commands, 300);
    expect(stateHash(resumed.state)).toBe(later);
    resumed.persistence.close();
  });

  it('a backup taken while the engine is mid-write loses only the unfinished record', async () => {
    const commands = script(3, 260);
    const { persistence, state } = await run(commands);
    const hash = stateHash(state);
    persistence.close();
    const segments = fs.readdirSync(data).filter((n) => n.startsWith('journal-')).sort();
    fs.appendFileSync(path.join(data, segments.at(-1)!), 'cafebabe\t{"n":99999,"seq":"1","stre'); // a record the engine was still writing
    const { path: backup } = backupEngineData(data, backups);
    fs.rmSync(data, { recursive: true, force: true });
    const { report } = restoreEngineData(backup, data);
    expect(report.truncatedBytes).toBeGreaterThan(0);
    expect(report.stateHash).toBe(hash);
  });
});

describe('backup integrity', () => {
  async function backedUp() {
    const { persistence } = await run(script(4, 250));
    persistence.close();
    return backupEngineData(data, backups);
  }

  it('verifies a good backup, and refuses one with a flipped byte, a missing file, a truncated file or an extra file', async () => {
    const { path: backup, manifest } = await backedUp();
    expect(verifyBackup(backup).files).toHaveLength(manifest.files.length);

    const journal = path.join(backup, manifest.files.find((f) => f.name.startsWith('journal-'))!.name);
    const original = fs.readFileSync(journal);
    const flipped = Buffer.from(original);
    flipped[Math.floor(flipped.length / 2)] = flipped[Math.floor(flipped.length / 2)]! ^ 0xff;
    fs.writeFileSync(journal, flipped);
    expect(() => verifyBackup(backup)).toThrow(/does not match its checksum/);

    fs.writeFileSync(journal, original.subarray(0, original.length - 10));
    expect(() => verifyBackup(backup)).toThrow(/wrong size/);

    fs.rmSync(journal);
    expect(() => verifyBackup(backup)).toThrow(/is missing/);

    fs.writeFileSync(journal, original);
    expect(verifyBackup(backup)).toBeDefined();
    fs.writeFileSync(path.join(backup, 'journal-000000999999.log'), 'extra');
    expect(() => verifyBackup(backup)).toThrow(/does not list/);
  });

  it('will not restore a damaged backup, and leaves the destination alone', async () => {
    const { path: backup, manifest } = await backedUp();
    fs.writeFileSync(path.join(backup, manifest.files[0]!.name), 'garbage');
    const target = path.join(root, 'restore');
    expect(() => restoreEngineData(backup, target)).toThrow();
    expect(fs.existsSync(target)).toBe(false);
  });

  it('a directory without a manifest is not a backup', async () => {
    const { path: backup } = await backedUp();
    fs.rmSync(path.join(backup, 'manifest.json'));
    expect(() => verifyBackup(backup)).toThrow(/no manifest/);
  });

  it('refuses to restore over existing engine data unless told to', async () => {
    const { path: backup } = await backedUp();
    expect(() => restoreEngineData(backup, data)).toThrow(/already holds engine data/);
    expect(restoreEngineData(backup, data, { force: true }).report.n).toBe(250);
  });

  it('has nothing to back up in an empty or missing directory, and ignores temp files', () => {
    expect(() => backupEngineData(data, backups)).toThrow(/Nothing to back up/);
    expect(() => backupEngineData(path.join(root, 'nope'), backups)).toThrow(/Nothing to back up/);
    fs.writeFileSync(path.join(data, 'snapshot-000000000010.tmp'), 'half');
    expect(() => backupEngineData(data, backups)).toThrow(/Nothing to back up/);
    expect(fs.existsSync(backups)).toBe(false); // nothing was created for a backup that did not happen
  });
});

describe('keeping backups', () => {
  it('keeps the newest N and lists them oldest first', async () => {
    const { persistence } = await run(script(5, 200));
    persistence.close();
    const times = ['2026-01-01T00:00:00Z', '2026-01-01T00:15:00Z', '2026-01-01T00:30:00Z', '2026-01-01T00:45:00Z'];
    for (const t of times) backupEngineData(data, backups, { now: () => new Date(t), keep: 2 });
    expect(listBackups(backups).map((p) => path.basename(p))).toEqual(['engine-2026-01-01T00-30-00-000Z', 'engine-2026-01-01T00-45-00-000Z']);
    expect(listBackups(path.join(root, 'none'))).toEqual([]);
  });
});

describe('uploading', () => {
  it('runs the operator\'s command with the backup path, and fails if the command does', async () => {
    const out = path.join(root, 'uploaded.txt');
    const node = JSON.stringify(process.execPath);
    await uploadBackup('/some/backup', `${node} -e "require('fs').writeFileSync(process.argv[1], process.env.BACKUP_PATH)" ${JSON.stringify(out)}`);
    expect(fs.readFileSync(out, 'utf8')).toBe('/some/backup');
    await expect(uploadBackup('/x', `${node} -e "process.exit(3)"`)).rejects.toThrow(/exited with 3/);
  });
});
