import { STREAM_FIELD } from '@cex/types';
import { describe, expect, it } from 'vitest';
import { IDEMPOTENCY_WINDOW_MS, Ledger, MAX_IDEMPOTENCY_ENTRIES, createState, processCommand } from '../engine/index.js';
import { recall, remember } from '../engine/state.js';
import { amt, Harness } from '../test-utils/harness.js';
import { decodeCommand } from './codec.js';
import { buildReply, NO_EFFECT } from './reply.js';

function setup(): Harness {
  const h = new Harness({ balances: new Ledger() }, false);
  h.configure();
  h.send('DEPOSIT', { asset: 'USDT', amount: amt('10000') }, 'bob');
  h.send('DEPOSIT', { asset: 'SOL', amount: amt('100') }, 'alice');
  return h;
}

/** Runs a command through the harness and builds its reply the way the runner does. */
function replyFor(h: Harness, ...args: Parameters<Harness['command']>) {
  const command = h.command(...args);
  const events = h.run(command);
  return buildReply(command, events, h.state.seq);
}

describe('buildReply', () => {
  const table = [
    {
      name: 'resting limit order',
      run: (h: Harness) => replyFor(h, 'PLACE_ORDER', { orderId: 'o1', market: 'SOL_USDT', side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1') }, 'bob'),
      expected: { status: 'OK', order: { orderId: 'o1', status: 'OPEN', filledQuantity: '0' } },
    },
    {
      name: 'fully filled taker',
      run: (h: Harness) => {
        h.limit('alice', 'a1', 'SELL', '100', '2');
        return replyFor(h, 'PLACE_ORDER', { orderId: 'o2', market: 'SOL_USDT', side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('2') }, 'bob');
      },
      expected: { status: 'OK', order: { orderId: 'o2', status: 'FILLED', filledQuantity: amt('2') } },
    },
    {
      name: 'partially filled then rests',
      run: (h: Harness) => {
        h.limit('alice', 'a1', 'SELL', '100', '1');
        return replyFor(h, 'PLACE_ORDER', { orderId: 'o3', market: 'SOL_USDT', side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('3') }, 'bob');
      },
      expected: { status: 'OK', order: { orderId: 'o3', status: 'PARTIALLY_FILLED', filledQuantity: amt('1') } },
    },
    {
      name: 'insufficient funds',
      run: (h: Harness) => replyFor(h, 'PLACE_ORDER', { orderId: 'o4', market: 'SOL_USDT', side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1000') }, 'bob'),
      expected: { status: 'REJECTED', code: 'INSUFFICIENT_FUNDS', order: { orderId: 'o4', status: 'REJECTED', rejectCode: 'INSUFFICIENT_FUNDS' } },
    },
    {
      name: 'cancel',
      run: (h: Harness) => {
        h.limit('bob', 'b1', 'BUY', '90', '1');
        return replyFor(h, 'CANCEL_ORDER', { orderId: 'b1', market: 'SOL_USDT' }, 'bob');
      },
      expected: { status: 'OK', order: { orderId: 'b1', status: 'CANCELLED', filledQuantity: '0' } },
    },
    {
      name: 'cancel of another user\'s order carries no order state',
      run: (h: Harness) => {
        h.limit('bob', 'b1', 'BUY', '90', '1');
        return replyFor(h, 'CANCEL_ORDER', { orderId: 'b1', market: 'SOL_USDT' }, 'alice');
      },
      expected: { status: 'REJECTED', code: 'NOT_OWNER' },
    },
    {
      name: 'deposit',
      run: (h: Harness) => replyFor(h, 'DEPOSIT', { asset: 'USDT', amount: amt('5') }, 'bob'),
      expected: { status: 'OK', balance: { asset: 'USDT', available: amt('10005'), locked: '0' } },
    },
    {
      name: 'withdraw request locks',
      run: (h: Harness) => replyFor(h, 'WITHDRAW_REQUEST', { withdrawalId: 'w1', asset: 'SOL', amount: amt('10') }, 'alice'),
      expected: { status: 'OK', balance: { asset: 'SOL', available: amt('90'), locked: amt('10') } },
    },
    {
      name: 'command with no effect',
      run: (h: Harness) => replyFor(h, 'HALT_MARKET', { market: 'NOPE_USDT' }),
      expected: { status: 'REJECTED', code: NO_EFFECT },
    },
  ];

  it.each(table)('$name', ({ run, expected }) => {
    const reply = run(setup());
    expect(reply).toMatchObject(expected);
    if (!('order' in expected)) expect(reply.order).toBeUndefined();
  });

  it('gives the engineSeq of the last event, or the last processed seq when there are none', () => {
    const h = setup();
    const command = h.command('DEPOSIT', { asset: 'USDT', amount: amt('1') }, 'bob');
    const events = h.run(command);
    expect(buildReply(command, events, h.state.seq).engineSeq).toBe(events.at(-1)!.engineSeq);
    const none = h.command('HALT_MARKET', { market: 'NOPE' });
    expect(buildReply(none, h.run(none), h.state.seq).engineSeq).toBe(h.state.seq.toString());
  });

  it('answers a duplicate commandId with the original reply', () => {
    const h = setup();
    const first = replyFor(h, 'DEPOSIT', { asset: 'USDT', amount: amt('5') }, 'bob', 'dup');
    const again = replyFor(h, 'DEPOSIT', { asset: 'USDT', amount: amt('5') }, 'bob', 'dup');
    expect(h.lastReplayed).toBe(true);
    expect(again).toEqual(first);
  });
});

describe('decodeCommand', () => {
  const entry = (body: unknown): string[] => [STREAM_FIELD, typeof body === 'string' ? body : JSON.stringify(body)];
  const valid = { commandId: 'c1', type: 'DEPOSIT', userId: 'u1', ts: 1, payload: { asset: 'USDT', amount: '1' } };

  it('accepts a well-formed command', () => {
    expect(decodeCommand(entry(valid))).toEqual({ ok: true, command: valid });
  });

  it.each([
    ['no fields (entry trimmed away)', null, null],
    ['not JSON', [STREAM_FIELD, '{oops'], null],
    ['no commandId', entry({ ...valid, commandId: undefined }), null],
    ['unknown type', entry({ ...valid, type: 'DROP_TABLES' }), 'c1'],
    ['nested payload', entry({ ...valid, payload: { a: { b: 1 } } }), 'c1'],
    ['missing ts', entry({ ...valid, ts: undefined }), 'c1'],
  ])('rejects %s without throwing', (_name, fields, commandId) => {
    const decoded = decodeCommand(fields as string[] | null);
    expect(decoded.ok).toBe(false);
    if (!decoded.ok) expect(decoded.commandId).toBe(commandId);
  });
});

describe('idempotency window', () => {
  it('forgets commands older than 24 hours', () => {
    const state = createState();
    const deposit = { commandId: 'old', type: 'DEPOSIT' as const, userId: 'u', ts: 0, payload: { asset: 'USDT', amount: '1' } };
    processCommand(state, deposit, { engineSeq: 1n, now: 0 });
    expect(processCommand(state, deposit, { engineSeq: 2n, now: IDEMPOTENCY_WINDOW_MS }).replayed).toBe(true);
    // Any later command moves the window; the old key falls out and the same commandId is new again.
    processCommand(state, { ...deposit, commandId: 'new' }, { engineSeq: 2n, now: IDEMPOTENCY_WINDOW_MS + 1 });
    expect(state.idempotency.has('cmd:old')).toBe(false);
    expect(processCommand(state, deposit, { engineSeq: 3n, now: IDEMPOTENCY_WINDOW_MS + 2 }).replayed).toBe(false);
  });

  it('keeps first-seen time on a replay so eviction stays in age order', () => {
    const state = createState();
    remember(state, ['a'], [], 0);
    remember(state, ['b'], [], 10);
    remember(state, ['a'], [], 20);
    expect([...state.idempotency.keys()]).toEqual(['a', 'b']);
    expect(state.idempotency.get('a')!.at).toBe(0);
  });

  it('caps the number of entries', () => {
    const state = createState();
    for (let index = 0; index <= MAX_IDEMPOTENCY_ENTRIES; index += 1) state.idempotency.set(`k${index}`, { events: [], at: 5 });
    remember(state, ['last'], [], 5);
    expect(state.idempotency.size).toBe(MAX_IDEMPOTENCY_ENTRIES);
    expect(recall(state, ['k0', 'k1'])).toBeUndefined();
    expect(recall(state, ['last'])).toEqual([]);
  });
});
