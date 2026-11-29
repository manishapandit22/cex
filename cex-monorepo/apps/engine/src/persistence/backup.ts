import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { recoverState, type RecoveryReport } from './persistence.js';

/**
 * Backups of the engine's data directory (Phase 19 step 7): its snapshots and journal segments, copied with a
 * manifest of SHA-256 sums so a copy that rotted or was cut short is caught when it is checked or restored.
 *
 * Safe to run beside a live engine. Snapshots are written to a temp file and renamed into place, so a copied snapshot is
 * always whole. Journal segments are append-only, so a copy may end partway through a record, and recovery already
 * treats that as a torn tail: it cuts it off and replays what came before. Snapshots are copied before journals, so the
 * journal copied is never older than the snapshots.
 */

export interface BackupFile { name: string; size: number; sha256: string; }
export interface BackupManifest {
  version: 1;
  createdAt: string;
  files: BackupFile[];
  newestSnapshot: string | null;
  journalSegments: number;
}

const MANIFEST = 'manifest.json';
const isData = (name: string): boolean => /^snapshot-\d{12}\.json$/.test(name) || /^journal-\d{12}\.log$/.test(name);

function sha256(file: string): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    for (let read = fs.readSync(fd, buffer, 0, buffer.length, null); read > 0; read = fs.readSync(fd, buffer, 0, buffer.length, null)) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** Directory names sort in time order and are valid on every filesystem (no colons). */
const stamp = (date: Date): string => date.toISOString().replace(/[:.]/g, '-');

export function listBackups(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((name) => /^engine-\d{4}-\d{2}-\d{2}T/.test(name)).sort().map((name) => path.join(root, name));
}

export interface BackupOptions {
  now?: () => Date;
  /** Backups to keep in `root`; older ones are deleted after a successful new one. Default 96 (a day at 15 minutes). */
  keep?: number;
}

export function backupEngineData(source: string, root: string, options: BackupOptions = {}): { path: string; manifest: BackupManifest } {
  const names = fs.existsSync(source) ? fs.readdirSync(source).filter(isData) : [];
  if (names.length === 0) throw new Error(`Nothing to back up: ${source} holds no snapshots or journal.`);
  const created = (options.now ?? (() => new Date()))();
  const target = path.join(root, `engine-${stamp(created)}`);
  fs.mkdirSync(target, { recursive: true });
  try {
    // Snapshots first, then journals (see the note at the top). Each file is hashed after it is copied.
    const ordered = [...names.filter((n) => n.startsWith('snapshot-')).sort(), ...names.filter((n) => n.startsWith('journal-')).sort()];
    const files: BackupFile[] = [];
    for (const name of ordered) {
      const copy = path.join(target, name);
      try {
        fs.copyFileSync(path.join(source, name), copy);
      } catch (error) {
        // Pruned by the engine between listing and copying: it has been superseded by a newer snapshot, so skip it.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      files.push({ name, size: fs.statSync(copy).size, sha256: sha256(copy) });
    }
    const snapshots = files.filter((f) => f.name.startsWith('snapshot-'));
    const manifest: BackupManifest = {
      version: 1, createdAt: created.toISOString(), files,
      newestSnapshot: snapshots.at(-1)?.name ?? null,
      journalSegments: files.filter((f) => f.name.startsWith('journal-')).length,
    };
    fs.writeFileSync(path.join(target, `${MANIFEST}.tmp`), JSON.stringify(manifest, null, 2));
    fs.renameSync(path.join(target, `${MANIFEST}.tmp`), path.join(target, MANIFEST)); // a backup without a manifest is not a backup
    const keep = options.keep ?? 96;
    for (const old of listBackups(root).slice(0, Math.max(0, listBackups(root).length - keep))) fs.rmSync(old, { recursive: true, force: true });
    return { path: target, manifest };
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true }); // never leave a half backup that looks like a whole one
    throw error;
  }
}

/** Re-reads every file and compares it with the manifest. Throws on a missing, resized or altered file. */
export function verifyBackup(backup: string): BackupManifest {
  const manifestPath = path.join(backup, MANIFEST);
  if (!fs.existsSync(manifestPath)) throw new Error(`${backup} has no manifest: it is not a complete backup.`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BackupManifest;
  if (manifest.version !== 1) throw new Error(`Unknown backup format version ${String(manifest.version)}.`);
  if (manifest.files.length === 0) throw new Error('The manifest lists no files.');
  for (const file of manifest.files) {
    const full = path.join(backup, file.name);
    if (!fs.existsSync(full)) throw new Error(`Backup file ${file.name} is missing.`);
    if (fs.statSync(full).size !== file.size) throw new Error(`Backup file ${file.name} has the wrong size.`);
    if (sha256(full) !== file.sha256) throw new Error(`Backup file ${file.name} does not match its checksum.`);
  }
  const listed = new Set(manifest.files.map((f) => f.name));
  for (const name of fs.readdirSync(backup)) if (isData(name) && !listed.has(name)) throw new Error(`Backup contains ${name}, which the manifest does not list.`);
  return manifest;
}

export interface RestoreResult { manifest: BackupManifest; report: RecoveryReport; }

/**
 * Puts a verified backup into `destination` and recovers from it, which replays the journal and runs the invariant
 * checks, so a restore that returns has produced a state that adds up. Refuses a destination that already holds engine
 * data unless `force` is set: restoring over a live directory by mistake is how data is lost.
 */
export function restoreEngineData(backup: string, destination: string, options: { force?: boolean } = {}): RestoreResult {
  const manifest = verifyBackup(backup);
  const existing = fs.existsSync(destination) ? fs.readdirSync(destination).filter(isData) : [];
  if (existing.length > 0 && !options.force) throw new Error(`${destination} already holds engine data (${existing.length} files). Move it away, or pass force.`);
  fs.mkdirSync(destination, { recursive: true });
  for (const name of existing) fs.rmSync(path.join(destination, name));
  for (const file of manifest.files) {
    const copy = path.join(destination, file.name);
    fs.copyFileSync(path.join(backup, file.name), copy);
    if (sha256(copy) !== file.sha256) throw new Error(`${file.name} changed while it was being restored.`);
  }
  const { report } = recoverState(destination);
  return { manifest, report };
}

/**
 * Hands a finished backup to whatever moves it off the machine (aws s3 sync, rclone, a scp). The command comes from
 * the operator's environment and runs with the backup's path in BACKUP_PATH. A non-zero exit is an error: a backup
 * that never left the machine is not a backup.
 */
export function uploadBackup(backupPath: string, command: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, stdio: 'inherit', env: { ...process.env, BACKUP_PATH: backupPath } });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Upload command exited with ${String(code)}.`))));
  });
}
