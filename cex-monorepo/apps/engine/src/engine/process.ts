import { MarketStatus, type Command, type Event } from '@cex/types';
import { checkBook } from './assert.js';
import { checkInvariants } from './invariants.js';
import { completeWithdrawal, deposit, rejectWithdrawal, requestWithdrawal } from './balance-commands.js';
import { cancelOrder } from './cancel-order.js';
import type { Draft } from './events.js';
import { configureMarket, setMarketStatus } from './market-admin.js';
import { marketSymbol } from './payload.js';
import { placeOrder } from './place-order.js';
import { recall, remember, type EngineState } from './state.js';
import type { ProcessContext, ProcessResult } from './types.js';

function idempotencyKeys(command: Command): string[] {
  const keys = [`cmd:${command.commandId}`];
  const clientOrderId = command.payload.clientOrderId;
  if (command.type === 'PLACE_ORDER' && command.userId && typeof clientOrderId === 'string') {
    keys.push(`cli:${command.userId}:${clientOrderId}`);
  }
  return keys;
}

function route(state: EngineState, command: Command, ctx: ProcessContext): Draft[] {
  switch (command.type) {
    case 'PLACE_ORDER': return placeOrder(state, command, ctx);
    case 'CANCEL_ORDER': return cancelOrder(state, command);
    case 'MARKET_CONFIG': return configureMarket(state, command);
    case 'HALT_MARKET': return setMarketStatus(state, command, MarketStatus.HALTED);
    case 'RESUME_MARKET': return setMarketStatus(state, command, MarketStatus.ACTIVE);
    case 'DEPOSIT': return deposit(state, command);
    case 'WITHDRAW_REQUEST': return requestWithdrawal(state, command);
    case 'WITHDRAW_COMPLETE': return completeWithdrawal(state, command);
    case 'WITHDRAW_REJECT': return rejectWithdrawal(state, command);
    default: return [];
  }
}

/**
 * Applies one command to the engine state and returns the events it produced.
 * Pure: it reads no clock and does no I/O. The caller supplies the first sequence number and the time,
 * and must advance its counter by `events.length` unless `replayed` is true.
 */
export function processCommand(state: EngineState, command: Command, ctx: ProcessContext): ProcessResult {
  const keys = idempotencyKeys(command);
  const prior = recall(state, keys);
  if (prior) {
    remember(state, keys, prior, ctx.now);
    return { events: prior, replayed: true };
  }
  if (ctx.engineSeq <= state.seq) throw new Error(`engineSeq ${ctx.engineSeq} is not after the last processed ${state.seq}.`);

  const drafts = route(state, command, ctx);
  const events: Event[] = drafts.map((entry, index) => ({
    engineSeq: (ctx.engineSeq + BigInt(index)).toString(),
    commandId: command.commandId,
    type: entry.type,
    ts: ctx.now,
    data: entry.data,
  }));
  if (events.length > 0) state.seq = ctx.engineSeq + BigInt(events.length) - 1n;
  remember(state, keys, events, ctx.now);

  if (state.assertInvariants) {
    const symbol = marketSymbol(command.payload);
    const market = symbol === undefined ? undefined : state.markets.get(symbol);
    if (market) checkBook(market.book, market.config.symbol);
    checkInvariants(state);
  }
  return { events, replayed: false };
}

export const Engine = { process: processCommand };
