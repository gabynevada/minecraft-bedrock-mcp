import { randomUUID } from "node:crypto";
import { agentContext } from "../../agent/context.js";
import type { PackedVolume } from "../../scan/types.js";

export interface SchematicCheckpoint {
  id: string;
  owner: string;
  expiresAt: number;
  original: PackedVolume;
  expected: PackedVolume;
  uncertain: boolean;
  busy: boolean;
}

/** A bounded block-permutation checkpoint, never an inventory/entity/NBT backup. */
export class SchematicCheckpoints {
  private readonly entries = new Map<string, SchematicCheckpoint>();
  private owner(): string {
    const context = agentContext.getStore();
    return JSON.stringify([
      context?.access?.role ?? "admin",
      context?.access?.principal ?? context?.controllerKey ?? "local",
    ]);
  }
  private prune(): void {
    for (const [id, entry] of this.entries)
      if (entry.expiresAt <= Date.now() && !entry.busy) this.entries.delete(id);
  }
  clear(): void {
    this.entries.clear();
  }
  create(original: PackedVolume, ttlSeconds: number): SchematicCheckpoint {
    this.prune();
    const reserved = [...this.entries.values()].reduce(
      (sum, entry) => sum + entry.original.indices.length * 2,
      0
    );
    if (
      this.entries.size >= 8 ||
      reserved + original.indices.length * 2 > 262144
    )
      throw new Error(
        "Checkpoint capacity reached (8 handles / 262144 retained cells); discard a checkpoint or wait for expiry"
      );
    const entry: SchematicCheckpoint = {
      id: randomUUID(),
      owner: this.owner(),
      expiresAt: Date.now() + ttlSeconds * 1000,
      original,
      expected: original,
      uncertain: false,
      busy: false,
    };
    this.entries.set(entry.id, entry);
    return entry;
  }
  get(id: string): SchematicCheckpoint {
    this.prune();
    const entry = this.entries.get(id);
    if (!entry || entry.owner !== this.owner() || entry.expiresAt <= Date.now())
      throw new Error(
        "Checkpoint unavailable, expired, or not owned by this principal"
      );
    return entry;
  }
  discard(id: string): void {
    const entry = this.get(id);
    if (entry.busy) throw new Error("Checkpoint is in use");
    this.entries.delete(id);
  }
}

/** Compare complete permutations once per palette entry. Different captures
 * may use different slot numbers. Unknown cells never count as a match. */
export function differences(a: PackedVolume, b: PackedVolume): number[] {
  const key = ({ block, states }: PackedVolume["palette"][number]) =>
    JSON.stringify([
      block,
      Object.entries(states).sort(([a], [b]) => a.localeCompare(b)),
    ]);
  const left = a.palette.map(key),
    right = b.palette.map(key);
  const changed: number[] = [];
  for (let i = 0; i < a.indices.length; i++) {
    const slot = a.indices[i]!;
    if (!slot || left[slot - 1] !== right[b.indices[i]! - 1]) changed.push(i);
  }
  return changed;
}

/** Zero marks a skip in the private export grid. Include paired halves when
 * either half or its support changes. Never follow links outside the capture. */
export function restoreSelection(
  original: PackedVolume,
  current: PackedVolume,
  changes: number[]
): PackedVolume {
  const { min, max } = original.bounds;
  const w = max.x - min.x + 1,
    plane = w * (max.z - min.z + 1);
  const indices = new Uint16Array(original.indices.length);
  const queue = [...changes];
  for (const i of queue) indices[i] = original.indices[i]!;
  const include = (i: number) => {
    if (i >= 0 && i < indices.length && !indices[i]) {
      indices[i] = original.indices[i]!;
      queue.push(i);
    }
  };
  for (const i of queue) {
    for (const grid of [original, current]) {
      const sample = grid.palette[grid.indices[i]! - 1]!;
      const above = grid.palette[grid.indices[i + plane]! - 1];
      if (
        above &&
        ("upper_block_bit" in above.states || "head_piece_bit" in above.states)
      )
        include(i + plane);
      if ("upper_block_bit" in sample.states) {
        const other = i + (sample.states.upper_block_bit ? -plane : plane);
        const mate = grid.palette[grid.indices[other]! - 1];
        if (
          mate?.block === sample.block &&
          mate.states.upper_block_bit === !sample.states.upper_block_bit
        )
          include(other);
      }
      // Bedrock bed direction points from the foot to the head.
      if ("head_piece_bit" in sample.states) {
        const d = sample.states.direction;
        const step = sample.states.head_piece_bit ? -1 : 1;
        const dx = d === 1 ? -step : d === 3 ? step : 0,
          dz = d === 0 ? step : d === 2 ? -step : 0;
        const x = i % w,
          row = (i % plane) + dz * w;
        if (x + dx < 0 || x + dx >= w || row < 0 || row >= plane) continue;
        const other = i + dx + dz * w;
        const mate = grid.palette[grid.indices[other]! - 1];
        if (
          mate?.block === sample.block &&
          mate.states.direction === d &&
          mate.states.head_piece_bit === !sample.states.head_piece_bit
        )
          include(other);
      }
    }
  }
  return { ...original, indices };
}
