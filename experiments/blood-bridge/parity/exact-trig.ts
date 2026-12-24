/** Sine and cosine to 300 bits, rounded once: what `trig.blood` has to return. */

const BITS = 300n;
const ONE = 1n << BITS;

function toFixed(x: number): bigint {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  const bits = view.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const mantissa = exponent ? fraction | (1n << 52n) : fraction;
  const shift = BITS + BigInt((exponent || 1) - 1075);
  const size = shift >= 0n ? mantissa << shift : mantissa >> -shift;
  return x < 0 ? -size : size;
}

function toNumber(value: bigint): number {
  if (value === 0n) return 0;
  const size = value < 0n ? -value : value;
  const drop = BigInt(size.toString(2).length - 53);
  let kept = drop > 0n ? size >> drop : size << -drop;
  if (drop > 0n) {
    const rest = size & ((1n << drop) - 1n);
    const half = 1n << (drop - 1n);
    if (rest > half || (rest === half && kept & 1n)) kept++;
  }
  const result = Number(kept) * 2 ** (Number(drop) - Number(BITS));
  return value < 0n ? -result : result;
}

function inverseTangent(n: bigint): bigint {
  let term = (ONE << 20n) / n;
  let sum = term;
  for (let k = 3n; term !== 0n; k += 2n) {
    term = -term / (n * n);
    sum += term / k;
  }
  return sum >> 20n;
}
const PI = 4n * (4n * inverseTangent(5n) - inverseTangent(239n));

export function exactSinCos(x: number): [sin: number, cos: number] {
  if (x === 0) return [x, 1];
  const angle = toFixed(x) % (2n * PI);
  let term = ONE;
  const sums = [ONE, 0n];
  for (let k = 1n; term !== 0n && term !== -1n; k++) {
    term = ((term * angle) >> BITS) / k;
    sums[Number(k & 1n)]! += k & 2n ? -term : term;
  }
  return [toNumber(sums[1]!), toNumber(sums[0]!)];
}

/** Runs `use` with `Math.sin` and `Math.cos` rounded correctly. */
export function withExactTrig<T>(use: () => T): T {
  const { sin, cos } = Math;
  Math.sin = (x) => exactSinCos(x)[0];
  Math.cos = (x) => exactSinCos(x)[1];
  try {
    return use();
  } finally {
    Math.sin = sin;
    Math.cos = cos;
  }
}

/** The arctangent of a fraction from 0 to 1. */
function tangentOf(top: bigint, bottom: bigint): bigint {
  let t = (top << BITS) / bottom;
  // Halving the angle eight times leaves a series that ends soon.
  for (let i = 0; i < 8; i++) t = (t << BITS) / (ONE + root(ONE * ONE + t * t));
  const square = (t * t) >> BITS;
  let sum = 0n;
  for (let k = 1n; t !== 0n; k += 2n) {
    sum += k & 2n ? -t / k : t / k;
    t = (t * square) >> BITS;
  }
  return sum << 8n;
}

function root(n: bigint): bigint {
  let r = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) {
    const next = (r + n / r) >> 1n;
    if (next >= r) return r;
    r = next;
  }
}

/** `Math.atan2`, correctly rounded. */
export function exactAtan2(y: number, x: number): number {
  if (!y || !x) return Math.atan2(y, x);
  const [a, b] = [toFixed(Math.abs(y)), toFixed(Math.abs(x))];
  const angle = a <= b ? tangentOf(a, b) : PI / 2n - tangentOf(b, a);
  const size = toNumber(x < 0 ? PI - angle : angle);
  return y < 0 ? -size : size;
}
