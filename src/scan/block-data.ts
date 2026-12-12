import type { BlockSample } from "./types.js";
export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function blockId(value: unknown): value is string {
  return (
    typeof value === "string" && /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(value)
  );
}

export function states(value: unknown): BlockSample["states"] | null {
  const record = object(value);
  if (!record) return null;
  if (
    Object.values(record).some(
      (v) =>
        typeof v !== "string" &&
        typeof v !== "boolean" &&
        !(typeof v === "number" && Number.isFinite(v))
    )
  )
    return null;
  return Object.fromEntries(
    Object.entries(record).sort(([a], [b]) => a.localeCompare(b))
  ) as BlockSample["states"];
}
