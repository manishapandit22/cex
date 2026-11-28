/**
 * Points for a small line chart, from scaled-integer prices. The arithmetic is BigInt (no floats): y is worked out
 * in hundredths of a pixel and printed with two places. Values that do not vary draw a flat line in the middle.
 */
export function sparklinePoints(values: readonly string[], width: number, height: number): string {
  const numbers = values.filter((value) => /^\d+$/.test(value)).map((value) => BigInt(value));
  if (numbers.length < 2) return '';
  let low = numbers[0]!;
  let high = numbers[0]!;
  for (const value of numbers) {
    if (value < low) low = value;
    if (value > high) high = value;
  }
  const range = high - low;
  const w = BigInt(width);
  const h = BigInt(height);
  const steps = BigInt(numbers.length - 1);
  const hundredths = (value: bigint): string => `${value / 100n}.${(value % 100n).toString().padStart(2, '0')}`;
  return numbers.map((value, index) => {
    const x = (BigInt(index) * w * 100n) / steps;
    const y = range === 0n ? (h * 100n) / 2n : h * 100n - ((value - low) * h * 100n) / range;
    return `${hundredths(x)},${hundredths(y)}`;
  }).join(' ');
}

/** Whether the line ended above where it started; true when there is nothing to compare. */
export function sparklineUp(values: readonly string[]): boolean {
  const numbers = values.filter((value) => /^\d+$/.test(value)).map((value) => BigInt(value));
  const first = numbers[0];
  const last = numbers[numbers.length - 1];
  return first === undefined || last === undefined || last >= first;
}
