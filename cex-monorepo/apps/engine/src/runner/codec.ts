import { STREAM_FIELD, type Command, type CommandType } from '@cex/types';

const COMMAND_TYPES: ReadonlySet<string> = new Set<CommandType>([
  'PLACE_ORDER', 'CANCEL_ORDER', 'DEPOSIT', 'WITHDRAW_REQUEST', 'WITHDRAW_COMPLETE', 'WITHDRAW_REJECT',
  'MARKET_CONFIG', 'HALT_MARKET', 'RESUME_MARKET',
]);

/** A raw stream entry as ioredis returns it: the id and a flat [field, value, field, value, ...] list. */
export type StreamEntry = [id: string, fields: string[]];

export type Decoded =
  | { ok: true; command: Command }
  | { ok: false; commandId: string | null; reason: string };

function fieldValue(fields: string[], name: string): string | undefined {
  for (let index = 0; index + 1 < fields.length; index += 2) {
    if (fields[index] === name) return fields[index + 1];
  }
  return undefined;
}

function isPayload(value: unknown): value is Command['payload'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => typeof entry === 'string' || typeof entry === 'boolean');
}

/**
 * Turns one engine.commands entry into a Command. Malformed entries are reported, never thrown, so that a
 * single bad producer cannot stop the engine; the runner acknowledges and skips them.
 */
export function decodeCommand(fields: string[] | null): Decoded {
  const raw = fields === null ? undefined : fieldValue(fields, STREAM_FIELD);
  if (raw === undefined) return { ok: false, commandId: null, reason: 'missing data field' };
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ok: false, commandId: null, reason: 'data is not JSON' };
  }
  if (typeof body !== 'object' || body === null) return { ok: false, commandId: null, reason: 'data is not an object' };
  const record = body as Record<string, unknown>;
  const commandId = typeof record.commandId === 'string' && record.commandId.length > 0 ? record.commandId : null;
  if (commandId === null) return { ok: false, commandId: null, reason: 'missing commandId' };
  if (typeof record.type !== 'string' || !COMMAND_TYPES.has(record.type)) return { ok: false, commandId, reason: 'unknown type' };
  if (record.userId !== undefined && typeof record.userId !== 'string') return { ok: false, commandId, reason: 'userId is not a string' };
  if (typeof record.ts !== 'number' || !Number.isFinite(record.ts)) return { ok: false, commandId, reason: 'ts is not a number' };
  if (!isPayload(record.payload)) return { ok: false, commandId, reason: 'payload is not a flat object' };
  const command: Command = {
    commandId, type: record.type as CommandType, ts: record.ts, payload: record.payload,
    ...(typeof record.userId === 'string' ? { userId: record.userId } : {}),
  };
  return { ok: true, command };
}

export function encode(value: unknown): [string, string] {
  return [STREAM_FIELD, JSON.stringify(value)];
}
