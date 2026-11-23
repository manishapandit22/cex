import type { Command } from '@cex/types';
import { balanceDrafts, draft, type Draft } from './events.js';
import type { WithdrawalResult } from './balances.js';
import type { EngineState } from './state.js';

const SCALED = /^\d+$/;

function textField(payload: Command['payload'], key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function amountField(payload: Command['payload'], key: string): bigint | null {
  const value = payload[key];
  if (typeof value !== 'string' || !SCALED.test(value)) return null;
  const amount = BigInt(value);
  return amount > 0n ? amount : null;
}

function rejected(command: Command, rejectCode: string): Draft[] {
  return [draft('COMMAND_REJECTED', { type: command.type, userId: command.userId ?? null, rejectCode })];
}

const WITHDRAWAL_CODES: Record<Exclude<WithdrawalResult, 'OK'>, string> = {
  DUPLICATE: 'DUPLICATE_WITHDRAWAL',
  INSUFFICIENT_FUNDS: 'INSUFFICIENT_FUNDS',
  UNKNOWN: 'UNKNOWN_WITHDRAWAL',
};

function outcome(state: EngineState, command: Command, result: WithdrawalResult): Draft[] {
  return result === 'OK' ? balanceDrafts(state.balances) : rejected(command, WITHDRAWAL_CODES[result]);
}

export function deposit(state: EngineState, command: Command): Draft[] {
  const asset = textField(command.payload, 'asset');
  const amount = amountField(command.payload, 'amount');
  if (!command.userId || asset === null || amount === null) return rejected(command, 'INVALID_PAYLOAD');
  state.balances.deposit(command.userId, asset, amount, textField(command.payload, 'depositId') ?? command.commandId);
  return balanceDrafts(state.balances);
}

export function requestWithdrawal(state: EngineState, command: Command): Draft[] {
  const withdrawalId = textField(command.payload, 'withdrawalId');
  const asset = textField(command.payload, 'asset');
  const amount = amountField(command.payload, 'amount');
  if (!command.userId || withdrawalId === null || asset === null || amount === null) return rejected(command, 'INVALID_PAYLOAD');
  return outcome(state, command, state.balances.requestWithdrawal(command.userId, withdrawalId, asset, amount));
}

export function completeWithdrawal(state: EngineState, command: Command): Draft[] {
  const withdrawalId = textField(command.payload, 'withdrawalId');
  if (withdrawalId === null) return rejected(command, 'INVALID_PAYLOAD');
  return outcome(state, command, state.balances.completeWithdrawal(withdrawalId));
}

export function rejectWithdrawal(state: EngineState, command: Command): Draft[] {
  const withdrawalId = textField(command.payload, 'withdrawalId');
  if (withdrawalId === null) return rejected(command, 'INVALID_PAYLOAD');
  return outcome(state, command, state.balances.rejectWithdrawal(withdrawalId));
}
