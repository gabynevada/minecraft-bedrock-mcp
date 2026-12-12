/** Lifetime totals with percentiles over the latest 256 finite, nonnegative values. */
export class Samples {
  private values: number[] = [];
  private next = 0;
  count = 0;
  total = 0;
  max = 0;
  add(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.values[this.next] = value;
    this.next = (this.next + 1) % 256;
    this.count++;
    this.total += value;
    this.max = Math.max(this.max, value);
  }
  snapshot() {
    const sorted = [...this.values].sort((a, b) => a - b);
    const percentile = (p: number): number =>
      sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
    return {
      count: this.count,
      mean: this.count ? this.total / this.count : 0,
      max: this.max,
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      recentSamples: sorted.length,
    };
  }
}
