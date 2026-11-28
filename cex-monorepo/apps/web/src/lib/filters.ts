/** What the filter boxes on the orders page hold. Empty string means "any". */
export interface HistoryFilters {
  market: string;
  side: '' | 'BUY' | 'SELL';
  status: '' | 'FILLED' | 'CANCELLED' | 'REJECTED';
  /** yyyy-mm-dd from a date input, in the person's own time zone. */
  from: string;
  to: string;
}

export const noFilters: HistoryFilters = { market: '', side: '', status: '', from: '', to: '' };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The query the API takes. The dates are days in the person's time zone, so "from" is the start of that day and "to"
 * the last millisecond of its day, converted to UTC instants. A malformed day is left out rather than sent.
 */
export function toQuery(filters: HistoryFilters, kind: 'orders' | 'trades'): Record<string, string> {
  const query: Record<string, string> = {};
  if (filters.market) query.market = filters.market;
  if (filters.side) query.side = filters.side;
  if (kind === 'orders' && filters.status) query.status = filters.status;
  if (DAY.test(filters.from)) query.from = new Date(`${filters.from}T00:00:00.000`).toISOString();
  if (DAY.test(filters.to)) query.to = new Date(`${filters.to}T23:59:59.999`).toISOString();
  return query;
}

/** An error to show when "from" is after "to", or null. */
export function rangeError(filters: HistoryFilters): string | null {
  return DAY.test(filters.from) && DAY.test(filters.to) && filters.from > filters.to ? 'The start date is after the end date.' : null;
}

export const isFiltered = (filters: HistoryFilters): boolean => Object.values(filters).some((value) => value !== '');
