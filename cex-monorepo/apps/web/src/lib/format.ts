import { SCALE, fromScaled, toScaled } from '@cex/money';

/**
 * The only module that turns scaled money into text and text into scaled money (Section 8.4). Everything is
 * BigInt and string work: no Number(), no parseFloat(), so nothing is ever rounded by a float and no NaN can
 * appear. Values arrive as the decimal strings the API sends, or as bigint.
 */

const SCALE_DIGITS = 8;
const EMPTY = '—';

type Scaled = string | bigint | null | undefined;

/** A scaled string as bigint, or null if it is not a plain non-negative integer. */
function toBig(value: Scaled): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return null;
  return BigInt(value);
}

/** Decimal places a step needs: a tick of 1_000_000 (0.01) shows 2 places, 100_000 (0.001) shows 3. */
export function decimalsForStep(step: Scaled): number {
  const value = toBig(step);
  if (value === null || value <= 0n) return SCALE_DIGITS;
  let decimals = SCALE_DIGITS;
  let rest = value;
  while (decimals > 0 && rest % 10n === 0n) {
    rest /= 10n;
    decimals -= 1;
  }
  return decimals;
}

function group(whole: string): string {
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Exactly `decimals` places, cut (never rounded up, so a displayed amount is never more than is held). */
function fixed(value: bigint, decimals: number, grouped: boolean): string {
  const negative = value < 0n;
  const [whole = '0', fraction = ''] = fromScaled(negative ? -value : value, { trimTrailingZeros: false }).split('.');
  const text = decimals > 0 ? `${grouped ? group(whole) : whole}.${fraction.slice(0, decimals).padEnd(decimals, '0')}` : (grouped ? group(whole) : whole);
  return negative ? `-${text}` : text;
}

export interface FormatOptions {
  /** Places to show; defaults to what `step` needs, or all 8. */
  decimals?: number;
  grouped?: boolean;
}

/** A price, shown with the places its market's tick size allows. */
export function formatPrice(value: Scaled, tickSize?: Scaled, options: FormatOptions = {}): string {
  const big = toBig(value);
  if (big === null) return EMPTY;
  return fixed(big, options.decimals ?? decimalsForStep(tickSize), options.grouped ?? true);
}

/** A quantity, shown with the places the market's lot size allows. */
export function formatQty(value: Scaled, lotSize?: Scaled, options: FormatOptions = {}): string {
  const big = toBig(value);
  if (big === null) return EMPTY;
  return fixed(big, options.decimals ?? decimalsForStep(lotSize), options.grouped ?? true);
}

/** A balance or an amount in quote currency: up to 8 places, trailing zeros trimmed. */
export function formatAmount(value: Scaled, options: { grouped?: boolean } = {}): string {
  const big = toBig(value);
  if (big === null) return EMPTY;
  const negative = big < 0n;
  const [whole = '0', fraction] = fromScaled(negative ? -big : big).split('.');
  const head = options.grouped === false ? whole : group(whole);
  const text = fraction ? `${head}.${fraction}` : head;
  return negative ? `-${text}` : text;
}

/** 24h change in basis points: (last - open) / open. Null when there is no open price to compare with. */
export function changeBps(last: Scaled, open: Scaled): bigint | null {
  const l = toBig(last);
  const o = toBig(open);
  if (l === null || o === null || o <= 0n) return null;
  return ((l - o) * 10_000n) / o;
}

/** Basis points as a signed percentage with two places: 420n -> "+4.20%". */
export function formatPct(bps: bigint | null | undefined): string {
  if (bps === null || bps === undefined) return EMPTY;
  const abs = bps < 0n ? -bps : bps;
  const text = `${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}%`;
  return bps < 0n ? `-${text}` : bps > 0n ? `+${text}` : text;
}

/** A large amount in short form (1.2M, 340.5K), for volumes. */
export function formatCompact(value: Scaled): string {
  const big = toBig(value);
  if (big === null) return EMPTY;
  const units: Array<[bigint, string]> = [[1_000_000_000n, 'B'], [1_000_000n, 'M'], [1_000n, 'K']];
  const whole = big / SCALE;
  for (const [size, suffix] of units) {
    if (whole >= size) {
      const tenths = (whole * 10n) / size;
      return `${tenths / 10n}.${tenths % 10n}${suffix}`;
    }
  }
  return fixed(big, 2, true);
}

/**
 * What a person typed in an amount box, as the scaled integer the API takes. Accepts "12", "12.5", ".5" and "5.";
 * refuses empty text, signs, exponents, separators, a second dot, and more than 8 places. Zero parses (callers
 * decide whether zero is allowed). Returns null rather than throwing, so a half-typed box is just "not valid yet".
 */
export function parseInputToScaled(text: string): bigint | null {
  const trimmed = text.trim();
  if (!/^(\d+\.?\d*|\.\d+)$/.test(trimmed)) return null;
  const normalised = (trimmed.startsWith('.') ? `0${trimmed}` : trimmed).replace(/\.$/, '');
  try {
    return toScaled(normalised);
  } catch {
    return null;
  }
}

/** A scaled value as the plain text to put back into an input box. */
export function toInputText(value: bigint): string {
  return fromScaled(value);
}

/** `part` as a share of `whole`, as a CSS width such as "37%" (whole numbers, 0 to 100). For bars only. */
export function barWidth(part: Scaled, whole: Scaled): string {
  const p = toBig(part);
  const w = toBig(whole);
  if (p === null || w === null || w <= 0n || p <= 0n) return '0%';
  const share = (p * 100n) / w;
  return `${(share > 100n ? 100n : share).toString()}%`;
}
