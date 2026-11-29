import fs from 'node:fs';
import path from 'node:path';
import type { Command, Event } from '@cex/types';
import { checkInvariants, createState, processCommand, type EngineState } from '../engine/index.js';
import { parseJournalName, readSegment } from './journal.js';
import { listNumbered, parseSnapshotName, readSnapshot } from './persistence.js';
import { restoreState } from './state-codec.js';

export interface ReplayOptions {
  /**
   * Start from the newest valid snapshot whose engine sequence is at or below this. Events after that snapshot are
   * produced again from the journal, so a projection that is known to hold everything up to this sequence is
   * completed, and anything it already holds is simply written again (the projection's writes are idempotent).
   * Without it, replay starts from the newest snapshot.
   */
  maxSnapshotSeq?: bigint;
  /** Events are handed over in batches of about this many, in order. */
  batchSize?: number;
}

export interface ReplayReport {
  /** Command number of the snapshot replay started from, or null when it started from the very beginning. */
  fromSnapshot: number | null;
  /** Engine sequence of that starting point (0 from the beginning). */
  startSeq: bigint;
  commandsReplayed: number;
  eventsEmitted: number;
  endSeq: bigint;
  /** Bytes at the end of the journal that were not a whole record and were ignored (left in place). */
  ignoredTailBytes: number;
}

/**
 * Re-runs the engine's journal and hands every event it produces to `onBatch`, without changing anything on disk. It
 * exists to bring Postgres up to date after a restore: the events that were lost with the Redis stream are made again
 * from the commands, which are deterministic, so they are the same events the engine produced the first time.
 *
 * It can only reach back as far as the snapshots and journal that exist. If no snapshot is old enough and the journal
 * does not start at the beginning, it says so rather than starting from a point that would leave a hole.
 */
export async function replayEvents(dir: string, options: ReplayOptions, onBatch: (events: Event[]) => Promise<void> | void): Promise<ReplayReport> {
  if (!fs.existsSync(dir)) throw new Error(`Engine data directory ${dir} does not exist.`);
  const limit = options.maxSnapshotSeq;
  const batchSize = options.batchSize ?? 500;

  let state: EngineState | null = null;
  let n = 0;
  let fromSnapshot: number | null = null;
  for (const entry of listNumbered(dir, parseSnapshotName).reverse()) {
    const file = readSnapshot(path.join(dir, entry.name));
    if (!file || file.n !== entry.n) continue;
    if (limit !== undefined && BigInt(file.state.seq) > limit) continue; // too new: events before it could not be re-made
    state = restoreState(file.state);
    n = file.n;
    fromSnapshot = file.n;
    break;
  }
  const segments = listNumbered(dir, parseJournalName);
  if (state === null) {
    // No usable snapshot: only the very beginning of the journal can stand in for one.
    // (The journal's oldest segments are removed once a snapshot supersedes them, so the beginning may be gone.)
    if (segments.length > 0 && segments[0]?.n !== 1) {
      throw new Error(`No snapshot${limit === undefined ? '' : ` at or before engine sequence ${limit}`} and the journal does not start at the beginning. Restore an older engine backup, one taken before that point.`);
    }
    state = createState();
  }
  const startSeq = state.seq;

  let buffer: Event[] = [];
  let commandsReplayed = 0;
  let eventsEmitted = 0;
  let ignoredTailBytes = 0;
  const flush = async (force: boolean): Promise<void> => {
    if (buffer.length === 0 || (!force && buffer.length < batchSize)) return;
    const batch = buffer;
    buffer = [];
    await onBatch(batch);
  };

  for (const [index, segment] of segments.entries()) {
    const file = path.join(dir, segment.name);
    const read = readSegment(file);
    for (const record of read.records) {
      if (record.n <= n) continue;
      if (record.n !== n + 1) throw new Error(`Journal gap in ${segment.name}: expected record ${n + 1}, found ${record.n}.`);
      const result = processCommand(state, record.command as Command, { engineSeq: BigInt(record.seq), now: record.now });
      n = record.n;
      commandsReplayed += 1;
      // A command seen again returns the events it made the first time, with their old numbers. They are not new.
      if (!result.replayed && result.events.length > 0) {
        buffer.push(...result.events);
        eventsEmitted += result.events.length;
        await flush(false);
      }
    }
    if (read.torn) {
      if (index !== segments.length - 1) throw new Error(`Journal ${segment.name} is corrupt before its end and later segments exist.`);
      ignoredTailBytes = fs.statSync(file).size - read.validBytes;
    }
  }
  checkInvariants(state);
  await flush(true);
  return { fromSnapshot, startSeq, commandsReplayed, eventsEmitted, endSeq: state.seq, ignoredTailBytes };
}
