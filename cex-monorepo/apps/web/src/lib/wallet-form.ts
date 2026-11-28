import { formatAmount, parseInputToScaled } from './format';

export type MoveKind = 'deposit' | 'withdraw';

export interface MoveCheck {
  /** A message to show under the box, or null when the amount can be sent. */
  error: string | null;
  /** The scaled amount, present only when there is no error. */
  amount?: bigint;
}

/**
 * The checks the wallet dialogs do before sending: a real, positive amount with at most 8 places, and for a
 * withdrawal no more than is available. Server-side limits (the deposit caps) are the server's to apply and its
 * message is shown if they are hit.
 */
export function checkMove(kind: MoveKind, text: string, asset: string, available: bigint): MoveCheck {
  if (asset === '') return { error: 'Choose an asset.' };
  if (text.trim() === '') return { error: 'Enter an amount.' };
  const amount = parseInputToScaled(text);
  if (amount === null) return { error: 'Enter a valid amount, with at most 8 decimal places.' };
  if (amount <= 0n) return { error: 'The amount must be greater than zero.' };
  if (kind === 'withdraw' && amount > available) return { error: `You only have ${formatAmount(available)} ${asset} available.` };
  return { error: null, amount };
}
