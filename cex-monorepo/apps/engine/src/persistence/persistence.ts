import fs from 'node:fs';
import path from 'node:path';
import type { Command } from '@cex/types';
import { checkInvariants, createState, processCommand, type EngineState } from '../engine/index.js';
import { crcHex } from './crc32.js';
import { JournalWriter, journalName, parseJournalName, readSegment, type FsyncPolicy } from './journal.js';
import { restoreState, serializeState, stateHash, type StateSnapshot } from './state-codec.js';

export interface PersistenceLogger {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
}

const silent: PersistenceLogger = { info: () => undefined, warn: () => undefined };

export interface PersistenceOptions {
  /** ENGINE_DATA_DIR. Created if missing. */
  dir: string;
  /** ENGINE_FSYNC_MS: 'always', or the group-commit interval in milliseconds. */
  fsync?: FsyncPolicy;
  /** SNAPSHOT_EVERY_N. */
  snapshotEveryN?: number;
  /** A snapshot is also taken when this much time has passed since the last one (and commands arrived). */
  snapshotEveryMs?: number;
  /** Snapshots kept on disk, with the journal needed to replay from the oldest of them. */
  keepSnapshots?: number;
  /** Build the very first state when there is no snapshot and no journal (SEED_FROM_DB). */
  seed?: () => Promise<EngineState>;
  assertInvariants?: boolean;
  now?: () => number;
  logger?: PersistenceLogger;
}

export interface RecoveryReport {
  /** Number of the snapshot recovery started from, or null when there was none. */
  snapshotN: number | null;
  replayed: number;
  /** Bytes cut from the end of the last journal segment. */
  truncatedBytes: number;
  /** Snapshot files that failed validation and were skipped. */
  skippedSnapshots: string[];
  /** Commands journaled so far; the next record is n + 1. */
  n: number;
  lastStreamId: string | null;
  stateHash: string;
}

const pad = (n: number): string => n.toString().padStart(12, '0');
const snapshotName = (n: number): string => `snapshot-${pad(n)}.json`;

export function parseSnapshotName(name: string): number | null {
  const match = /^snapshot-(\d{12})\.json$/.exec(name);
  return match ? Number(match[1]) : null;
}

export interface SnapshotFile { version: 1; n: number; lastStreamId: string | null; state: StateSnapshot; }

export function listNumbered(dir: string, parse: (name: string) => number | null): Array<{ n: number; name: string }> {
  return fs.readdirSync(dir)
    .map((name) => ({ n: parse(name), name }))
    .filter((entry): entry is { n: number; name: string } => entry.n !== null)
    .sort((a, b) => a.n - b.n);
}

function syncDirectory(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch {
    // Directories cannot be opened for fsync on every platform (Windows). The file itself was synced.
  }
}

/** File format: `<crc32 hex of body>\n<json body>`. */
export function readSnapshot(file: string): SnapshotFile | null {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const newline = text.indexOf('\n');
    if (newline !== 8) return null;
    const body = text.slice(9);
    if (crcHex(body) !== text.slice(0, 8)) return null;
    const parsed = JSON.parse(body) as SnapshotFile;
    return parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Section 3.6 recovery: newest valid snapshot, then every journal record after it, stopping at the first
 * record that fails its CRC (the torn tail is truncated). Invariants are checked before returning.
 * A bad record anywhere but the last segment means acknowledged commands are missing, so it throws.
 *
 * With `readOnly` it changes nothing on disk: no directory is created, no temp file removed, and a torn tail is
 * left where it is and simply not replayed. That is the mode for looking at the state of an engine that may be
 * running (the reconciliation job), where the tail may only be a record that is still being written.
 */
export function recoverState(dir: string, assertInvariants = false, log: PersistenceLogger = silent, readOnly = false): { state: EngineState; report: RecoveryReport } {
  if (readOnly) {
    if (!fs.existsSync(dir)) throw new Error(`Engine data directory ${dir} does not exist.`);
  } else {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of fs.readdirSync(dir)) if (name.endsWith('.tmp')) fs.rmSync(path.join(dir, name));
  }

  const skippedSnapshots: string[] = [];
  let state: EngineState | null = null;
  let snapshotN: number | null = null;
  let n = 0;
  let lastStreamId: string | null = null;
  for (const entry of listNumbered(dir, parseSnapshotName).reverse()) {
    const file = readSnapshot(path.join(dir, entry.name));
    if (!file || file.n !== entry.n) {
      skippedSnapshots.push(entry.name);
      log.warn({ file: entry.name }, 'Skipping invalid snapshot');
      continue;
    }
    state = restoreState(file.state, assertInvariants);
    snapshotN = file.n;
    n = file.n;
    lastStreamId = file.lastStreamId;
    break;
  }
  state ??= createState({ assertInvariants });

  const segments = listNumbered(dir, parseJournalName);
  let replayed = 0;
  let truncatedBytes = 0;
  for (const [index, segment] of segments.entries()) {
    const file = path.join(dir, segment.name);
    const read = readSegment(file);
    const isLast = index === segments.length - 1;
    for (const record of read.records) {
      if (record.n <= n) continue;
      if (record.n !== n + 1) throw new Error(`Journal gap in ${segment.name}: expected record ${n + 1}, found ${record.n}.`);
      processCommand(state, record.command as Command, { engineSeq: BigInt(record.seq), now: record.now });
      n = record.n;
      lastStreamId = record.streamId ?? lastStreamId;
      replayed += 1;
    }
    if (read.torn) {
      if (!isLast) throw new Error(`Journal ${segment.name} is corrupt before its end and later segments exist; acknowledged commands may be lost.`);
      truncatedBytes = fs.statSync(file).size - read.validBytes;
      if (!readOnly) fs.truncateSync(file, read.validBytes);
      log.warn({ file: segment.name, truncatedBytes, readOnly }, readOnly ? 'Ignored torn journal tail' : 'Truncated torn journal tail');
    }
  }
  checkInvariants(state);
  return { state, report: { snapshotN, replayed, truncatedBytes, skippedSnapshots, n, lastStreamId, stateHash: stateHash(state) } };
}

/**
 * The engine's durable side (Phase 10): a journal written before each command is processed, periodic
 * snapshots, and recovery from both. Plain synchronous file I/O; it knows nothing about Redis.
 */
export class Persistence {
  private readonly writer: JournalWriter;
  private readonly snapshotEveryN: number;
  private readonly snapshotEveryMs: number;
  private readonly keep: number;
  private readonly now: () => number;
  private readonly log: PersistenceLogger;
  private n = 0;
  private lastStreamId: string | null = null;
  private lastSnapshotN = 0;
  private lastSnapshotAt: number;

  private constructor(private readonly options: PersistenceOptions & { dir: string }) {
    this.now = options.now ?? Date.now;
    this.writer = new JournalWriter(options.dir, options.fsync ?? 50, this.now);
    this.snapshotEveryN = options.snapshotEveryN ?? 100_000;
    this.snapshotEveryMs = options.snapshotEveryMs ?? 5 * 60 * 1000;
    this.keep = options.keepSnapshots ?? 3;
    this.log = options.logger ?? silent;
    this.lastSnapshotAt = this.now();
  }

  /** Recovers (or seeds) the state and opens the journal for appending. */
  static async open(options: PersistenceOptions): Promise<{ persistence: Persistence; state: EngineState; report: RecoveryReport }> {
    const persistence = new Persistence(options);
    let { state, report } = recoverState(options.dir, options.assertInvariants ?? false, persistence.log);
    persistence.n = report.n;
    persistence.lastStreamId = report.lastStreamId;
    persistence.lastSnapshotN = report.snapshotN ?? 0;

    const empty = report.snapshotN === null && report.n === 0;
    if (empty && options.seed) {
      state = await options.seed();
      state.assertInvariants = options.assertInvariants ?? false;
      persistence.writeSnapshot(state);
      report = { ...report, stateHash: stateHash(state) };
    }
    persistence.writer.open(persistence.n + 1);
    return { persistence, state, report };
  }

  get journaled(): number { return this.n; }
  get lastStream(): string | null { return this.lastStreamId; }

  /**
   * Call before processCommand. Returns the engineSeq and clock reading to give it: the record holds
   * exactly those, which is what makes replay reproduce this run.
   */
  record(state: EngineState, command: Command, streamId: string | null, now: number = this.now()): { engineSeq: bigint; now: number } {
    const engineSeq = state.seq + 1n;
    this.n += 1;
    this.writer.append({ n: this.n, seq: engineSeq.toString(), streamId, now, command });
    if (streamId !== null) this.lastStreamId = streamId;
    return { engineSeq, now };
  }

  /** Call after a batch is processed and before it is acknowledged: syncs per policy, then snapshots if due. */
  commit(state: EngineState): void {
    this.writer.sync();
    if (this.n === this.lastSnapshotN) return;
    if (this.n - this.lastSnapshotN >= this.snapshotEveryN || this.now() - this.lastSnapshotAt >= this.snapshotEveryMs) {
      this.writeSnapshot(state);
    }
  }

  /** Writes a snapshot now, starts a new journal segment and removes what is no longer needed. */
  snapshotNow(state: EngineState): void {
    if (this.n !== this.lastSnapshotN || this.n === 0) this.writeSnapshot(state);
  }

  close(): void {
    this.writer.close();
  }

  private writeSnapshot(state: EngineState): void {
    const { dir } = this.options;
    this.writer.sync(true);
    const file: SnapshotFile = { version: 1, n: this.n, lastStreamId: this.lastStreamId, state: serializeState(state) };
    const body = JSON.stringify(file);
    const finalPath = path.join(dir, snapshotName(this.n));
    const tmpPath = path.join(dir, `snapshot-${pad(this.n)}.tmp`);
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeSync(fd, `${crcHex(body)}\n${body}`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, finalPath);
    syncDirectory(dir);
    this.lastSnapshotN = this.n;
    this.lastSnapshotAt = this.now();
    // Rotate: the next record opens a segment of its own, so old segments can be dropped whole.
    this.writer.open(this.n + 1);
    this.prune();
    this.log.info({ n: this.n, seq: state.seq.toString() }, 'Snapshot written');
  }

  private prune(): void {
    const { dir } = this.options;
    const snapshots = listNumbered(dir, parseSnapshotName);
    for (const old of snapshots.slice(0, Math.max(0, snapshots.length - this.keep))) fs.rmSync(path.join(dir, old.name));
    const kept = snapshots.slice(-this.keep);
    const oldest = kept[0]?.n;
    if (oldest === undefined) return;
    const segments = listNumbered(dir, parseJournalName);
    for (const [index, segment] of segments.entries()) {
      const next = segments[index + 1];
      // A segment is needed if any record in it is newer than the oldest kept snapshot.
      if (next !== undefined && next.n <= oldest + 1) fs.rmSync(path.join(dir, journalName(segment.n)));
    }
  }
}
