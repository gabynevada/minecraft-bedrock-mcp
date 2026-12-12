import { readPermits } from "../transport/work-policy.js";
import {
  planVolumeReads,
  volumeStrategy,
  type RegionSlice,
} from "./planner.js";
import { object, blockId, states } from "./block-data.js";
import { volumePosition, volumeIndex } from "./grid.js";
import { agentContext } from "../agent/context.js";
import type { World, Vector3 } from "../types/minecraft.js";
import { SCAN_LIMITS } from "../utils/constants/scan-limits.js";
import { readBatches, withScanCapacity } from "../utils/bounded-reads.js";
import {
  trackArea,
  forgetArea,
  waitForRegionReady,
} from "../utils/integration/ensure-loaded.js";
import type { HeightmapColumn } from "../utils/render/heightmap-ascii.js";
import type {
  BlockSample,
  Bounds2,
  Bounds3,
  Coverage,
  SurfaceObservation,
  VolumeObservation,
  PackedVolume,
} from "./types.js";

const MIN_Y = -64;
const MAX_Y = 319;
const AIR_IDS = new Set([
  "minecraft:air",
  "minecraft:cave_air",
  "minecraft:void_air",
]);
let areaSequence = 0;

function integer(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new Error(`${label} must be a safe integer.`);
  return value;
}

function height(value: unknown, label: string): number {
  const result = integer(value, label);
  if (result < MIN_Y || result > MAX_Y)
    throw new Error(`${label} must be between ${MIN_Y} and ${MAX_Y}.`);
  return result;
}

function horizontal(value: unknown, label: string): number {
  const result = integer(value, label);
  if (Math.abs(result) > 30000000)
    throw new Error(`${label} must be between -30000000 and 30000000.`);
  return result;
}

/** Validate exact inclusive corners, normalize their order, and enforce caps. */
export function validateBounds2(bounds: Bounds2): Bounds2 {
  const x = horizontal(bounds?.min?.x, "bounds.min.x");
  const z = horizontal(bounds?.min?.z, "bounds.min.z");
  const x2 = horizontal(bounds?.max?.x, "bounds.max.x");
  const z2 = horizontal(bounds?.max?.z, "bounds.max.z");
  const result = {
    min: { x: Math.min(x, x2), z: Math.min(z, z2) },
    max: { x: Math.max(x, x2), z: Math.max(z, z2) },
  };
  const count =
    (result.max.x - result.min.x + 1) * (result.max.z - result.min.z + 1);
  if (!Number.isSafeInteger(count) || count > SCAN_LIMITS.MAX_HEIGHTMAP_COLUMNS)
    throw new Error(
      `Surface bounds exceed ${SCAN_LIMITS.MAX_HEIGHTMAP_COLUMNS} columns.`
    );
  return result;
}

export function volumeSize(bounds: Bounds3): number {
  return (
    (Math.abs(bounds.max.x - bounds.min.x) + 1) *
    (Math.abs(bounds.max.y - bounds.min.y) + 1) *
    (Math.abs(bounds.max.z - bounds.min.z) + 1)
  );
}

export function validateBounds3(bounds: Bounds3): Bounds3 {
  const min = {
    x: horizontal(bounds?.min?.x, "bounds.min.x"),
    y: height(bounds?.min?.y, "bounds.min.y"),
    z: horizontal(bounds?.min?.z, "bounds.min.z"),
  };
  const max = {
    x: horizontal(bounds?.max?.x, "bounds.max.x"),
    y: height(bounds?.max?.y, "bounds.max.y"),
    z: horizontal(bounds?.max?.z, "bounds.max.z"),
  };
  const count = volumeSize({ min, max });
  if (!Number.isSafeInteger(count) || count > SCAN_LIMITS.MAX_VOLUME_CELLS)
    throw new Error(
      `Volume bounds exceed ${SCAN_LIMITS.MAX_VOLUME_CELLS} cells.`
    );
  return {
    min: {
      x: Math.min(min.x, max.x),
      y: Math.min(min.y, max.y),
      z: Math.min(min.z, max.z),
    },
    max: {
      x: Math.max(min.x, max.x),
      y: Math.max(min.y, max.y),
      z: Math.max(min.z, max.z),
    },
  };
}

/** Read leases retry only missing data; write-guard replay semantics are unsuitable. */
async function retryLoaded(
  world: World,
  bounds: Bounds3,
  readMissing: () => Promise<void>,
  complete: () => boolean,
  checkCancellation: () => void
): Promise<void> {
  if (complete()) return;
  checkCancellation();
  const connection = world.connectionSignal;
  const name = `mcprd_${Date.now().toString(36)}_${(areaSequence++).toString(36)}`;
  const context = agentContext.getStore();
  let added = false;
  let addUncertain = false;
  try {
    try {
      const { min, max } = bounds;
      const add = () =>
        world.runCommand(
          `tickingarea add ${min.x} ${min.y} ${min.z} ${max.x} ${max.y} ${max.z} ${name}`
        );
      // Drain lease acquisition even if the caller cancels, so its cleanup
      // cannot race an in-flight add and leak the ticking area.
      addUncertain = true;
      trackArea(world, name);
      const response = context
        ? await agentContext.run({ ...context, signal: undefined }, add)
        : await add();
      added = response.statusCode >= 0;
      addUncertain = false;
      if (!added) forgetArea(world, name);
    } catch {
      checkCancellation();
    }
    // Even a failed acquisition can recover a transient failed pack request.
    for (let attempt = 0; attempt < (added ? 2 : 1); attempt++) {
      checkCancellation();
      if (added) {
        await waitForRegionReady(world, bounds.min, bounds.max);
      }
      checkCancellation();
      await readMissing();
      if (complete()) break;
    }
  } finally {
    if (!connection?.aborted && (added || addUncertain)) {
      try {
        const remove = () => world.runCommand(`tickingarea remove ${name}`);
        const response = context
          ? await agentContext.run({ ...context, signal: undefined }, remove)
          : await remove();
        if (response.statusCode >= 0) forgetArea(world, name);
      } catch {
        // Keep the lease tracked so shutdown can retry cleanup.
      }
    }
  }
}

function coverage(requested: number, observed: number): Coverage {
  return {
    requested,
    observed,
    unknown: requested - observed,
    complete: requested === observed,
  };
}

/** Match only requested coordinates; conflicting duplicate responses are unknown. */
function normalizeBatch<T>(
  raw: unknown,
  requested: ReadonlyMap<string, unknown> | ReadonlySet<string>,
  key: (record: Record<string, unknown>) => string | null,
  normalize: (record: Record<string, unknown>) => T | null
): Map<string, T> {
  const accepted = new Map<string, T>();
  const seen = new Map<string, string>();
  const invalid = new Set<string>();
  for (const value of Array.isArray(raw) ? raw : []) {
    const record = object(value);
    if (!record) continue;
    const location = key(record);
    if (!location || !requested.has(location) || invalid.has(location))
      continue;
    const normalized = normalize(record);
    const signature = JSON.stringify(normalized);
    if (
      !normalized ||
      (seen.has(location) && seen.get(location) !== signature)
    ) {
      invalid.add(location);
      accepted.delete(location);
      continue;
    }
    seen.set(location, signature);
    accepted.set(location, normalized);
  }
  return accepted;
}

const locationKey = (p: Vector3) => `${p.x},${p.y},${p.z}`;

function normalizeLocations(batch: Vector3[], data: unknown) {
  const requested = new Set(batch.map(locationKey));
  return normalizeBatch(
    object(data)?.blocks,
    requested,
    (p) =>
      Number.isSafeInteger(p.x) &&
      Number.isSafeInteger(p.y) &&
      Number.isSafeInteger(p.z)
        ? `${String(p.x)},${String(p.y)},${String(p.z)}`
        : null,
    (p) => {
      const stateMap = states(
        p.states === undefined &&
          typeof p.block === "string" &&
          AIR_IDS.has(p.block)
          ? {}
          : p.states
      );
      if (
        (p.loaded !== undefined && p.loaded !== true) ||
        (p.unloaded !== undefined && p.unloaded !== false) ||
        !blockId(p.block) ||
        !stateMap
      )
        return null;
      return {
        x: p.x as number,
        y: p.y as number,
        z: p.z as number,
        block: p.block,
        states: stateMap,
        loaded: true,
      };
    }
  );
}

/** One sparse read without chunk loading. Preserve order and duplicates,
 * including an explicit unknown for missing or conflicting replies. */
export async function readLocations(world: World, locations: Vector3[]) {
  if (!locations.length || locations.length > SCAN_LIMITS.VOLUME_BATCH)
    throw new Error("Expected 1..512 locations");
  return withScanCapacity(world, locations.length, async (check) => {
    const unique = [
      ...new Map(locations.map((p) => [locationKey(p), p])).values(),
    ];
    let accepted = new Map<string, BlockSample>();
    await readBatches(
      unique,
      SCAN_LIMITS.VOLUME_BATCH,
      async (batch) => {
        check();
        const response = await world.blockQueryOp({
          op: "scan",
          locations: batch,
        });
        if (response.statusCode < 0)
          throw new Error(response.statusMessage || "Block scan failed");
        accepted = normalizeLocations(batch, response.data);
        return true;
      },
      { scope: world }
    );
    const blocks = locations.map(
      (p) =>
        accepted.get(locationKey(p)) ?? {
          ...p,
          block: null,
          states: {},
          loaded: false,
        }
    );
    return {
      blocks,
      coverage: coverage(blocks.length, blocks.filter((b) => b.loaded).length),
    };
  });
}

export async function readVolume(
  world: World,
  input: Bounds3
): Promise<VolumeObservation> {
  const bounds = validateBounds3(input);
  return withScanCapacity(world, volumeSize(bounds), async (check) => {
    const { indices, palette, ...metadata } = await scanVolume(
      world,
      bounds,
      check
    );
    const points = Array.from(indices, (index, i) => {
      const sample = palette[index - 1];
      return {
        ...volumePosition(bounds, i),
        loaded: !!sample,
        block: sample?.block ?? null,
        states: { ...sample?.states },
      };
    });
    return { ...metadata, points };
  });
}

export async function readPackedVolume(
  world: World,
  input: Bounds3
): Promise<PackedVolume> {
  const bounds = validateBounds3(input);
  return withScanCapacity(world, volumeSize(bounds), (check) =>
    scanVolume(world, bounds, check)
  );
}

async function scanVolume(
  world: World,
  bounds: Bounds3,
  checkCancellation: () => void
): Promise<PackedVolume> {
  const startedAt = Date.now();
  const indices = new Uint16Array(volumeSize(bounds));
  const palette: PackedVolume["palette"] = [];
  const slots = new Map<string, number>();
  // State keys have already been normalized. Intern only referenced entries.
  const intern = (block: string, states: BlockSample["states"]) => {
    const key = JSON.stringify([block, states]);
    let slot = slots.get(key);
    if (slot === undefined) {
      slot = palette.push({ block, states });
      slots.set(key, slot);
    }
    return slot;
  };
  let strategy: ReturnType<typeof volumeStrategy> | undefined;
  const compactMissing = new Set<number>();
  let readCalls = 0;
  const sweep = async (initial = false) => {
    const { slices, locations, probeUniform } = planVolumeReads(
      world,
      bounds,
      indices,
      initial ? undefined : compactMissing
    );
    compactMissing.clear();
    if (initial && probeUniform)
      strategy = volumeStrategy(world, bounds, agentContext.getStore()?.access);
    if (slices.length)
      await compactSweep(
        slices,
        initial,
        probeUniform && !(initial && strategy?.parallel)
      );
    await readBatches(
      locations,
      SCAN_LIMITS.VOLUME_BATCH,
      async (batch) => {
        checkCancellation();
        readCalls++;
        try {
          const response = await world.blockQueryOp({
            op: "scan",
            locations: batch,
          });
          checkCancellation();
          if (response.statusCode < 0) return false;
          const accepted = normalizeLocations(batch, response.data);
          for (const sample of accepted.values()) {
            const i = volumeIndex(bounds, sample.x, sample.y, sample.z);
            indices[i] = intern(sample.block, sample.states);
          }
          return true;
        } catch {
          checkCancellation();
          // A failed batch remains unknown and is eligible for the bounded retry.
          // Drain this window, but do not queue any later windows on failure.
          return false;
        }
      },
      { scope: world }
    );
  };
  const compactSweep = async (
    slices: RegionSlice[],
    initial: boolean,
    probeUniform: boolean
  ) => {
    // A stopped window leaves its undispatched slices eligible for recovery.
    if (initial) for (const slice of slices) compactMissing.add(slice.offset);
    const readSlice = async ([slice]: RegionSlice[]) => {
      const probe = probeUniform && slice!.offset === 0;
      const sparse = probe && world.supportsSparseRegions === true;
      checkCancellation();
      const { offset: start, count, selection, ranges } = slice!;
      const expected = selection?.length ?? count;
      readCalls++;
      try {
        const response = await world.blockQueryOp({
          op: "scan_region",
          ...(probe ? { probeUniform: true } : {}),
          ...(sparse ? { probeSparse: true } : {}),
          ...(ranges ? { ranges } : {}),
          from: bounds.min,
          to: bounds.max,
          offset: start,
          count,
        });
        checkCancellation();
        if (response.statusCode < 0) return false;
        const data = object(response.data);
        if (data && ("base" in data || "exceptions" in data)) {
          const base = object(data.base),
            baseStates = states(base?.states);
          if (
            !sparse ||
            data.offset !== 0 ||
            data.count !== indices.length ||
            Object.keys(data).length !== 4 ||
            !base ||
            Object.keys(base).length !== 2 ||
            !blockId(base.block) ||
            !baseStates ||
            !Array.isArray(data.exceptions) ||
            data.exceptions.length < 1 ||
            data.exceptions.length > SCAN_LIMITS.MAX_REGION_EXCEPTIONS
          )
            return false;
          // Validate every offset before publishing any coverage or palette.
          const changes: Array<[number, string, BlockSample["states"]]> = [];
          let previous = -1;
          for (const pair of data.exceptions) {
            if (!Array.isArray(pair) || pair.length !== 2) return false;
            const [at, value] = pair;
            const item = object(value),
              stateMap = states(item?.states);
            if (
              !Number.isSafeInteger(at) ||
              at <= previous ||
              at >= indices.length ||
              !item ||
              Object.keys(item).length !== 2 ||
              !blockId(item.block) ||
              !stateMap
            )
              return false;
            changes.push([at, item.block, stateMap]);
            previous = at;
          }
          indices.fill(intern(base.block, baseStates));
          for (const [at, id, stateMap] of changes)
            indices[at] = intern(id, stateMap);
          compactMissing.clear();
          return false;
        }
        if (data && "uniform" in data) {
          const entry = object(data.uniform);
          const stateMap = states(entry?.states);
          if (
            !probe ||
            data.offset !== 0 ||
            data.count !== indices.length ||
            Object.keys(data).length !== 3 ||
            !entry ||
            Object.keys(entry).length !== 2 ||
            !blockId(entry.block) ||
            !stateMap
          )
            return false;
          indices.fill(intern(entry.block, stateMap));
          compactMissing.clear();
          return false;
        }
        compactMissing.delete(start);
        // Never shift positions when a slice is truncated or its envelope is
        // inconsistent. Invalid individual entries remain unknown for recovery.
        if (
          data?.offset !== start ||
          data.count !== count ||
          !Array.isArray(data.palette) ||
          data.palette.length > expected ||
          !Array.isArray(data.indices) ||
          data.indices.length !== expected ||
          (selection
            ? JSON.stringify(data.ranges) !== JSON.stringify(ranges)
            : data.ranges !== undefined)
        )
          return false;
        // A partial retry must never promote known cells to pending.
        if (
          data.indices.every((v: unknown) => v === -1) &&
          !data.palette.length
        ) {
          if (!selection) compactMissing.add(start);
          // On a large cold read, drain the in-flight window and acquire
          // the lease before sending the rest of the same unloaded area.
          return !(initial && start === 0 && slices.length > 4);
        }
        const remap = new Uint16Array(data.palette.length);
        const local = data.palette.map((entry: unknown) => {
          const sample = object(entry);
          const stateMap = states(sample?.states);
          return sample && blockId(sample.block) && stateMap
            ? { block: sample.block, states: stateMap }
            : null;
        });
        for (let i = 0; i < expected; i++) {
          const index: unknown = data.indices[i];
          if (
            typeof index !== "number" ||
            !Number.isSafeInteger(index) ||
            index < 0
          )
            continue;
          const sample = local[index];
          if (sample) {
            if (!remap[index])
              remap[index] = intern(sample.block, sample.states);
            indices[start + (selection?.[i] ?? i)] = remap[index]!;
          }
        }
        return true;
      } catch {
        checkCancellation();
        return false;
      }
    };
    const options = {
      scope: world,
      rolling: true,
      cost: ([slice]: RegionSlice[]) => readPermits("cells", slice!.count),
    };
    if (probeUniform) {
      let more = false;
      await readBatches(
        [slices[0]!],
        1,
        async (batch) => {
          more = await readSlice(batch);
          return more;
        },
        options
      );
      if (!more) return;
    }
    await readBatches(
      probeUniform ? slices.slice(1) : slices,
      1,
      readSlice,
      options
    );
  };
  await sweep(true);
  checkCancellation();
  if (strategy && !indices.includes(0))
    strategy.observed(readCalls > 1 && palette.length > 1);
  await retryLoaded(
    world,
    bounds,
    sweep,
    () => !indices.includes(0),
    checkCancellation
  );
  checkCancellation();
  return {
    kind: "volume",
    dimension: "minecraft:overworld",
    bounds,
    resolution: 1,
    capture: { startedAt, completedAt: Date.now() },
    readCalls,
    indices,
    palette,
    coverage: coverage(
      indices.length,
      indices.reduce((n, i) => n + Number(i !== 0), 0)
    ),
  };
}

export async function readSurface(
  world: World,
  input: Bounds2,
  yMax = MAX_Y
): Promise<SurfaceObservation> {
  const bounds = validateBounds2(input);
  height(yMax, "yMax");
  const count =
    (bounds.max.x - bounds.min.x + 1) * (bounds.max.z - bounds.min.z + 1);
  return withScanCapacity(world, count, (check) =>
    scanSurface(world, bounds, yMax, check)
  );
}

async function scanSurface(
  world: World,
  bounds: Bounds2,
  yMax: number,
  checkCancellation: () => void
): Promise<SurfaceObservation> {
  const startedAt = Date.now();
  const columns: HeightmapColumn[] = [];
  for (let z = bounds.min.z; z <= bounds.max.z; z++)
    for (let x = bounds.min.x; x <= bounds.max.x; x++)
      columns.push({ x, z, y: null, blockName: null });
  let readCalls = 0;
  const compactMissing = new Set<number>();
  const sweep = async (pending: HeightmapColumn[], compact: boolean) => {
    const width = bounds.max.x - bounds.min.x + 1;
    await readBatches(
      pending,
      compact ? SCAN_LIMITS.COMPACT_SURFACE_BATCH : SCAN_LIMITS.SURFACE_BATCH,
      async (batch) => {
        checkCancellation();
        readCalls++;
        try {
          const first = batch[0]!;
          const offset =
            (first.z - bounds.min.z) * width + first.x - bounds.min.x;
          const response = await world.blockQueryOp({
            op: "heightmap",
            yMax,
            ...(compact
              ? {
                  compact: true,
                  from: { ...bounds.min, y: yMax },
                  to: { ...bounds.max, y: yMax },
                  offset,
                  count: batch.length,
                }
              : { columns: batch.map(({ x, z }) => ({ x, z })) }),
          });
          checkCancellation();
          if (response.statusCode < 0) return false;
          if (compact) compactMissing.delete(offset);
          const data = object(response.data);
          const normalize = (p: Record<string, unknown>) => {
            if (
              (p.loaded !== undefined && p.loaded !== true) ||
              (p.unloaded !== undefined && p.unloaded !== false) ||
              !Number.isSafeInteger(p.y) ||
              (p.y as number) < MIN_Y ||
              (p.y as number) > yMax ||
              !blockId(p.blockName)
            )
              return null;
            const column: Omit<HeightmapColumn, "x" | "z"> = {
              y: p.y as number,
              blockName: p.blockName,
            };
            if (
              Number.isSafeInteger(p.groundY) &&
              (p.groundY as number) >= MIN_Y &&
              (p.groundY as number) <= (p.y as number) &&
              blockId(p.groundBlock)
            ) {
              column.groundY = p.groundY as number;
              column.groundBlock = p.groundBlock;
            }
            return column;
          };
          if (compact) {
            if (
              data?.offset !== offset ||
              data.count !== batch.length ||
              !Array.isArray(data.palette) ||
              data.palette.length > batch.length ||
              !Array.isArray(data.indices) ||
              data.indices.length !== batch.length
            )
              return false;
            if (
              !data.palette.length &&
              data.indices.every((v: unknown) => v === -1)
            ) {
              compactMissing.add(offset);
              return true;
            }
            const palette = data.palette.map((raw: unknown) => {
              const p = object(raw);
              return p && normalize(p);
            });
            for (let i = 0; i < batch.length; i++) {
              const index: unknown = data.indices[i];
              if (
                typeof index !== "number" ||
                !Number.isSafeInteger(index) ||
                index < 0
              )
                continue;
              const sample = palette[index];
              if (sample) Object.assign(batch[i]!, sample);
            }
            return true;
          }
          const requested = new Map(batch.map((p) => [`${p.x},${p.z}`, p]));
          const accepted = normalizeBatch(
            data?.columns,
            requested,
            (p) =>
              Number.isSafeInteger(p.x) && Number.isSafeInteger(p.z)
                ? `${String(p.x)},${String(p.z)}`
                : null,
            (p) => {
              const value = normalize(p);
              return value && { x: p.x as number, z: p.z as number, ...value };
            }
          );
          for (const [location, column] of accepted)
            Object.assign(requested.get(location)!, column);
          return true;
        } catch {
          checkCancellation();
          return false;
        }
      },
      {
        scope: world,
        rolling: true,
        cost: (batch) => readPermits("columns", batch.length),
      }
    );
  };
  // Unloaded chunks may fail an entire native task. Track untouched slices
  // too, including later requests skipped when the first window failed.
  if (world.supportsCompactReads)
    for (let i = 0; i < columns.length; i += SCAN_LIMITS.COMPACT_SURFACE_BATCH)
      compactMissing.add(i);
  await sweep(columns, world.supportsCompactReads === true);
  await retryLoaded(
    world,
    { min: { ...bounds.min, y: MIN_Y }, max: { ...bounds.max, y: yMax } },
    async () => {
      // Walk in grid order, so only the final batch can be short.
      const compact: HeightmapColumn[] = [],
        sparse: HeightmapColumn[] = [];
      const size = SCAN_LIMITS.COMPACT_SURFACE_BATCH;
      for (let i = 0; i < columns.length; i++) {
        const column = columns[i]!;
        if (column.y !== null) continue;
        if (world.supportsCompactReads && compactMissing.has(i - (i % size)))
          compact.push(column);
        else sparse.push(column);
      }
      compactMissing.clear();
      if (compact.length) await sweep(compact, true);
      if (sparse.length) await sweep(sparse, false);
    },
    () => columns.every((p) => p.y !== null),
    checkCancellation
  );
  checkCancellation();
  return {
    kind: "surface",
    dimension: "minecraft:overworld",
    bounds,
    resolution: 1,
    capture: { startedAt, completedAt: Date.now() },
    readCalls,
    columns,
    coverage: coverage(
      columns.length,
      columns.filter((p) => p.y !== null).length
    ),
  };
}
