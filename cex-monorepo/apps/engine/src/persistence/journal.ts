import fs from 'node:fs';
import path from 'node:path';
import type { Command } from '@cex/types';
import { crcHex } from './crc32.js';

/**
 * What the engine needs to apply a command again: the command, the sequence number and clock it was given.
 * `n` counts journaled commands from 1 and never repeats; replayed duplicates take a number too.
 */
export interface JournalRecord {
  n: number;
  /** engineSeq given to the first event of the command (state.seq + 1 at the time), as a decimal string. */
  seq: string;
  /** Redis stream id the command came from, or null when it did not come from the stream. */
  streamId: string | null;
  now: number;
  command: Command;
}

const pad = (n: number): string => n.toString().padStart(12, '0');
export const journalName = (startN: number): string => `journal-${pad(startN)}.log`;

export function parseJournalName(name: string): number | null {
  const match = /^journal-(\d{12})\.log$/.exec(name);
  return match ? Number(match[1]) : null;
}

/** One line per record: `<crc32 hex>\t<json>\n`. The CRC covers the JSON text. */
export function encodeRecord(record: JournalRecord): string {
  const body = JSON.stringify(record);
  return `${crcHex(body)}\t${body}\n`;
}

export function decodeRecord(line: string): JournalRecord | null {
  if (line.indexOf('\t') !== 8) return null;
  const body = line.slice(9);
  if (crcHex(body) !== line.slice(0, 8)) return null;
  try {
    return JSON.parse(body) as JournalRecord;
  } catch {
    return null;
  }
}

export interface SegmentRead {
  records: JournalRecord[];
  /** Byte length of the valid prefix. */
  validBytes: number;
  /** True when bytes after the valid prefix exist: a torn or corrupt tail. */
  torn: boolean;
}

/** Reads records until the first one that is incomplete, fails its CRC or does not parse. */
export function readSegment(file: string): SegmentRead {
  const data = fs.readFileSync(file);
  const records: JournalRecord[] = [];
  let offset = 0;
  while (offset < data.length) {
    const end = data.indexOf(0x0a, offset);
    if (end === -1) break;
    const record = decodeRecord(data.toString('utf8', offset, end));
    if (!record) break;
    records.push(record);
    offset = end + 1;
  }
  return { records, validBytes: offset, torn: offset < data.length };
}

export type FsyncPolicy = 'always' | number;

/** Appends to the current segment. `sync()` is the durability point and honours the fsync policy. */
export class JournalWriter {
  private fd: number | null = null;
  private lastSyncAt = 0;
  private dirty = false;

  constructor(
    private readonly dir: string,
    private readonly policy: FsyncPolicy,
    private readonly clock: () => number = Date.now,
  ) {}

  /** Starts a segment whose first record will be `startN`. An existing file is appended to. */
  open(startN: number): void {
    this.close();
    this.fd = fs.openSync(path.join(this.dir, journalName(startN)), 'a');
  }

  append(record: JournalRecord): void {
    if (this.fd === null) throw new Error('Journal is not open.');
    fs.writeSync(this.fd, encodeRecord(record));
    this.dirty = true;
  }

  /** `always` syncs every call; a number groups commits and syncs at most once per that many milliseconds. */
  sync(force = false): void {
    if (this.fd === null || !this.dirty) return;
    const now = this.clock();
    if (!force && this.policy !== 'always' && now - this.lastSyncAt < this.policy) return;
    fs.fsyncSync(this.fd);
    this.lastSyncAt = now;
    this.dirty = false;
  }

  close(): void {
    if (this.fd === null) return;
    this.sync(true);
    fs.closeSync(this.fd);
    this.fd = null;
  }
}
