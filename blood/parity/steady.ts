/**
 * `Math.hypot` as Bun has it on macOS, on every system. Its last bit differs between macOS and Linux.
 * Blood computes what macOS does. With this, the TypeScript side does so too, and the comparisons can go
 * on asking for the same bits.
 *
 * Import this before anything that uses the original.
 */

/**
 * Whether the capital or the small form of a character is from a newer Unicode than 17, which Blood's
 * tables and the regular expressions of Bun have. For the case of letters Bun asks the ICU of the
 * system, or its own on Linux, which is newer.
 */
export const hasNewerCase = (one: string): boolean =>
  [one.toLowerCase(), one.toUpperCase()].some(
    (other) => other !== one && /\p{Cn}/u.test(one + other)
  );

const bits = new BigUint64Array(1);
const number = new Float64Array(bits.buffer);

/** `a + b`, and what rounding took from it. */
function sum(a: number, b: number): [number, number] {
  const s = a + b;
  const other = s - a;
  return [s, a - (s - other) + (b - other)];
}

/** `a * a`, and what rounding took from it. */
function square(a: number): [number, number] {
  const p = a * a;
  const wide = 134_217_729 * a;
  const hi = wide - (wide - a);
  const lo = a - hi;
  return [p, hi * hi - p + 2 * hi * lo + lo * lo];
}

/** `a + b`, rounded so that a second rounding cannot go wrong: to odd. */
function oddSum(a: number, b: number): number {
  const [s, rest] = sum(a, b);
  if (!rest) return s;
  number[0] = s;
  if (!(bits[0]! & 1n)) bits[0]! += rest > 0 === s > 0 ? 1n : -1n;
  return number[0]!;
}

/** `a * a + c`, rounded once. */
function fusedSquare(a: number, c: number): number {
  const [p, small] = square(a);
  const [low, lowRest] = sum(c, small);
  const [high, highRest] = sum(p, low);
  return high + oddSum(highRest, lowRest);
}

export function appleHypot(x: number, y: number): number {
  const [a, b] = [Math.abs(x), Math.abs(y)];
  const [small, large] = a < b ? [a, b] : [b, a];
  return Math.sqrt(fusedSquare(small, large * large));
}

const { hypot } = Math;
/** Numbers so large or small that their squares are not exact stay with the system. */
const isOrdinary = (v: number) => {
  const size = Math.abs(v);
  return size === 0 || (size > 1e-100 && size < 1e100);
};
if (process.platform !== "darwin")
  Math.hypot = (...all: number[]) => {
    if (!all.every(isOrdinary)) return hypot(...all);
    if (all.length === 2) return appleHypot(all[0]!, all[1]!);
    return Math.sqrt(all.reduce((total, v) => total + v * v, 0));
  };
