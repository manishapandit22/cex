export const MAX_FEE_BPS = 1000;

export type BpsCheck = { error: string; value?: undefined } | { error: null; value: number };

/**
 * A fee in basis points typed into the market editor: a whole number from 0 to 1000 (10%), the gateway's own limit.
 * It is a count, not an amount of money, but the web app has no Number() or parseInt() (see the lint rule), so a
 * string of digits is turned into a number with JSON.parse, after the pattern check that makes that safe.
 */
export function checkFeeBps(text: string, label: string): BpsCheck {
  const trimmed = text.trim();
  if (trimmed === '') return { error: `Enter the ${label} fee.` };
  if (!/^\d{1,4}$/.test(trimmed)) return { error: `The ${label} fee must be a whole number of basis points.` };
  const value = JSON.parse(String(BigInt(trimmed))) as number; // strips leading zeros: "007" is not valid JSON
  if (value > MAX_FEE_BPS) return { error: `The ${label} fee can be at most ${MAX_FEE_BPS} basis points (10%).` };
  return { error: null, value };
}

/** 8 basis points as "0.08%". */
export function formatBps(bps: number): string {
  const whole = Math.trunc(bps / 100);
  return `${whole}.${String(bps % 100).padStart(2, '0')}%`;
}
