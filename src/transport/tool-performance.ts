/** Bounded tool/action execution telemetry. Never retain arguments, identities, or result payloads. */
export class ToolPerformance {
  private readonly rows = new Map<
    string,
    {
      calls: number;
      failures: number;
      responseBytes: number;
      samples: number[];
    }
  >();
  record(
    tool: string,
    action: unknown,
    ms: number,
    bytes: number,
    failed: boolean
  ): void {
    const label =
      typeof action === "string" && /^[a-z_]{1,40}$/.test(action)
        ? action
        : "execute";
    const key = `${tool}.${label}`;
    const row = this.rows.get(key) ?? {
      calls: 0,
      failures: 0,
      responseBytes: 0,
      samples: [],
    };
    if (!this.rows.has(key) && this.rows.size >= 256) return;
    row.calls++;
    row.failures += Number(failed);
    row.responseBytes += bytes;
    row.samples.push(ms);
    if (row.samples.length > 128) row.samples.shift();
    this.rows.set(key, row);
  }
  snapshot() {
    return [...this.rows.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([operation, row]) => {
        const sorted = [...row.samples].sort((a, b) => a - b);
        const percentile = (p: number) =>
          sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ??
          0;
        return {
          operation,
          calls: row.calls,
          failures: row.failures,
          responseBytes: row.responseBytes,
          recentSamples: sorted.length,
          p50Ms: percentile(0.5),
          p95Ms: percentile(0.95),
        };
      });
  }
}
