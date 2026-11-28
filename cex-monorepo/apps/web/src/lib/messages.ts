import { RejectCode } from '@cex/types';
import { ApiError } from './api';

/** Section 8.4: every rejection code from Section 5.6 has a message a person can act on. */
export const REJECT_MESSAGES: Record<RejectCode, string> = {
  [RejectCode.INSUFFICIENT_FUNDS]: 'Not enough available balance for this order.',
  [RejectCode.MARKET_NOT_ACTIVE]: 'This market is not open for trading right now.',
  [RejectCode.INVALID_TICK]: 'The price is not a multiple of the market’s price step.',
  [RejectCode.INVALID_LOT]: 'The quantity is not a multiple of the market’s size step.',
  [RejectCode.BELOW_MIN_NOTIONAL]: 'The order is smaller than the market’s minimum order value.',
  [RejectCode.INVALID_FLAGS]: 'This combination of order options is not allowed.',
  [RejectCode.POST_ONLY_WOULD_CROSS]: 'A post-only order cannot be placed because it would match immediately.',
  [RejectCode.SELF_TRADE]: 'The order would have matched one of your own orders, so it was cancelled.',
  [RejectCode.DUPLICATE_ORDER]: 'This order was already submitted.',
  [RejectCode.ORDER_NOT_FOUND]: 'That order was not found, or it has already finished.',
  [RejectCode.NOT_OWNER]: 'That order belongs to another account.',
};

/** Gateway codes that are not engine rejections. */
const API_MESSAGES: Record<string, string> = {
  VALIDATION_ERROR: 'Some of the details are not valid. Check the highlighted fields.',
  UNAUTHORIZED: 'Please sign in again.',
  FORBIDDEN: 'You do not have permission to do that.',
  RATE_LIMITED: 'Too many requests. Wait a moment and try again.',
  ENGINE_BUSY: 'The exchange is busy. Try again in a few seconds.',
  EMAIL_TAKEN: 'An account with this email already exists.',
  INVALID_CREDENTIALS: 'The email or password is not correct.',
  UNKNOWN_ASSET: 'That asset is not available.',
  DEPOSIT_LIMIT_EXCEEDED: 'That is more than the most you can deposit at once.',
  DAILY_DEPOSIT_LIMIT_EXCEEDED: 'That would go over your daily deposit limit.',
  INVALID_CURSOR: 'That page link is no longer valid.',
};

/** A message for any error, never an empty string and never a raw code. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    return REJECT_MESSAGES[error.code as RejectCode] ?? API_MESSAGES[error.code] ?? (error.status >= 500 ? 'Something went wrong on our side. Try again.' : error.message || 'The request failed.');
  }
  if (error instanceof TypeError) return 'Cannot reach the server. Check your connection.';
  return 'Something went wrong. Try again.';
}
