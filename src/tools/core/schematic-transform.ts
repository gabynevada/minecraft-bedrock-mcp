import { rotatePoint3D } from "../../utils/math/rotation-algorithms.js";
import type { Position } from "../../utils/block-optimizer.js";

export interface SchematicTransform {
  rotation?: 0 | 90 | 180 | 270;
  mirror?: "x" | "z";
}
type States = Record<string, string | number | boolean>;
const clockwise = ["north", "east", "south", "west"];
function isDoor(block: string): boolean {
  return block.endsWith("_door") && !block.endsWith("_trapdoor");
}

/** New runtimes expose cardinal and legacy direction as aliases. Their default
 * pair anchors the numeric encoding; incrementing direction turns clockwise. */
function doorDirections(states: States): string[] | undefined {
  const direction = states.direction;
  const cardinal = states["minecraft:cardinal_direction"];
  if (
    typeof direction !== "number" ||
    !Number.isInteger(direction) ||
    direction < 0 ||
    direction > 3 ||
    typeof cardinal !== "string" ||
    !clockwise.includes(cardinal)
  )
    return undefined;
  const offset = (clockwise.indexOf(cardinal) - direction + 4) % 4;
  return Array.from(
    { length: 4 },
    (_, index) => clockwise[(offset + index) % 4]!
  );
}

/** An explicitly supplied alias overrides its default counterpart. Contradictory
 * explicitly supplied pairs fail before placement rather than relying on key order. */
export function mergeRuntimeStates(
  block: string,
  defaults: States,
  supplied: States
): States {
  const merged = { ...defaults, ...supplied };
  const directions = isDoor(block) ? doorDirections(defaults) : undefined;
  if (!directions) return merged;
  const direction = merged.direction;
  const cardinal = merged["minecraft:cardinal_direction"];
  if (
    typeof direction !== "number" ||
    !Number.isInteger(direction) ||
    !directions[direction] ||
    typeof cardinal !== "string" ||
    !directions.includes(cardinal)
  )
    throw new Error(`Invalid door direction alias on ${block}`);
  if (
    "direction" in supplied &&
    "minecraft:cardinal_direction" in supplied &&
    directions[direction] !== cardinal
  )
    throw new Error(
      `Conflicting direction and minecraft:cardinal_direction on ${block}`
    );
  if ("minecraft:cardinal_direction" in supplied && !("direction" in supplied))
    merged.direction = directions.indexOf(cardinal);
  else merged["minecraft:cardinal_direction"] = directions[direction]!;
  return merged;
}
const cardinals: Record<string, Position> = {
  east: { x: 1, y: 0, z: 0 },
  west: { x: -1, y: 0, z: 0 },
  south: { x: 0, y: 0, z: 1 },
  north: { x: 0, y: 0, z: -1 },
  up: { x: 0, y: 1, z: 0 },
  down: { x: 0, y: -1, z: 0 },
};
const fixedStates = new Set([
  "upside_down_bit",
  "upper_block_bit",
  "open_bit",
  "door_hinge_bit",
  "minecraft:vertical_half",
  "vertical_half",
  "top_slot_bit",
  "waterlogged",
  "waterlogged_bit",
  "persistent_bit",
  "update_bit",
  "powered_bit",
  "age",
  "age_bit",
  "moisturized_amount",
  "growth",
  "lit",
  "active",
  "active_bit",
  "infiniburn_bit",
  "color",
  "stone_slab_type",
  "stone_slab_type_2",
  "stone_slab_type_3",
  "stone_slab_type_4",
]);

export function hasTransform(transform?: SchematicTransform): boolean {
  return !!transform && (!!transform.rotation || !!transform.mirror);
}

/** Mirror first, then clockwise rotation viewed from above. */
function vector(point: Position, transform: SchematicTransform): Position {
  const mirrored = { ...point };
  if (transform.mirror === "x") mirrored.x = -mirrored.x;
  if (transform.mirror === "z") mirrored.z = -mirrored.z;
  return rotatePoint3D(
    mirrored,
    { x: 0, y: 0, z: 0 },
    "y",
    -(transform.rotation ?? 0)
  );
}

export function transformPosition(
  point: Position,
  bounds: { min: Position; max: Position },
  transform: SchematicTransform
): Position {
  const width = bounds.max.x - bounds.min.x;
  const depth = bounds.max.z - bounds.min.z;
  const corners = [
    vector({ x: 0, y: 0, z: 0 }, transform),
    vector({ x: width, y: 0, z: 0 }, transform),
    vector({ x: 0, y: 0, z: depth }, transform),
    vector({ x: width, y: 0, z: depth }, transform),
  ];
  const rotated = vector(
    { x: point.x - bounds.min.x, y: 0, z: point.z - bounds.min.z },
    transform
  );
  return {
    x: bounds.min.x + rotated.x - Math.min(...corners.map((p) => p.x)),
    y: point.y,
    z: bounds.min.z + rotated.z - Math.min(...corners.map((p) => p.z)),
  };
}

/** Transform a fragmented RLE grid in local coordinates, merging palette
 * slots whose states have become identical. A quarter turn or reflection
 * has fixed signed strides, so derive them once with the point transform. */
export function transformVoxelGrid(
  grid: Uint32Array,
  [width, height, depth]: [number, number, number],
  transform: SchematicTransform,
  slots: Uint32Array
): { grid: Uint32Array; size: [number, number, number] } {
  const swap = transform.rotation === 90 || transform.rotation === 270;
  const stride = swap ? depth : width;
  const bounds = {
    min: { x: 0, y: 0, z: 0 },
    max: { x: width - 1, y: height - 1, z: depth - 1 },
  };
  const index = (x: number, z: number) => {
    const p = transformPosition({ x, y: 0, z }, bounds, transform);
    return p.x + p.z * stride;
  };
  const start = index(0, 0);
  const dx = index(1, 0) - start;
  const dz = index(0, 1) - start;
  const output = new Uint32Array(grid.length);
  let source = 0;
  for (let y = 0; y < height; y++)
    for (let z = 0; z < depth; z++) {
      let dest = y * width * depth + start + z * dz;
      for (let x = 0; x < width; x++, dest += dx)
        output[dest] = slots[grid[source++]!]!;
    }
  return { grid: output, size: [stride, height, swap ? width : depth] };
}

/** Unknown state semantics must fail before any transformed block is written. */
export function transformStates(
  block: string,
  states: States,
  transform: SchematicTransform
): States {
  if (!hasTransform(transform)) return { ...states };
  if (!block.startsWith("minecraft:"))
    throw new Error(`Transforms do not support custom block ${block}`);
  const rotateDirection = (direction: string): string => {
    const source = cardinals[direction];
    if (!source)
      throw new Error(`Unsupported direction ${direction} on ${block}`);
    const result = vector(source, transform);
    return Object.keys(cardinals).find((name) => {
      const p = cardinals[name]!;
      return p.x === result.x && p.y === result.y && p.z === result.z;
    })!;
  };
  const numeric = (value: unknown, names: string[], key: string): number => {
    if (typeof value !== "number" || !Number.isInteger(value) || !names[value])
      throw new Error(`Unsupported ${key} value on ${block}`);
    return names.indexOf(rotateDirection(names[value]!));
  };
  const result = { ...states };
  const doorEncoding = isDoor(block) ? doorDirections(states) : undefined;
  for (const [key, value] of Object.entries(states)) {
    if (key === "pillar_axis") {
      if (!["x", "y", "z"].includes(String(value)))
        throw new Error(`Unsupported pillar axis on ${block}`);
      result[key] =
        (transform.rotation === 90 || transform.rotation === 270) &&
        value !== "y"
          ? value === "x"
            ? "z"
            : "x"
          : value;
    } else if (
      key === "minecraft:cardinal_direction" ||
      key === "cardinal_direction" ||
      key === "minecraft:facing_direction"
    ) {
      result[key] = rotateDirection(String(value));
    } else if (key === "facing_direction") {
      result[key] = numeric(
        value,
        ["down", "up", "north", "south", "west", "east"],
        key
      );
    } else if (key === "weirdo_direction" && block.endsWith("_stairs")) {
      result[key] = numeric(value, ["east", "west", "south", "north"], key);
    } else if (key === "minecraft:corner" && block.endsWith("_stairs")) {
      const corners: Record<string, string> = {
        none: "none",
        inner_left: "inner_right",
        inner_right: "inner_left",
        outer_left: "outer_right",
        outer_right: "outer_left",
      };
      if (typeof value !== "string" || !(value in corners))
        throw new Error(
          `Unsupported stair corner ${String(value)} on ${block}`
        );
      // Left/right are relative to facing: rotations preserve handedness,
      // while reflection reverses it for both inner and outer corners.
      result[key] = transform.mirror ? corners[value]! : value;
    } else if (key === "direction" && isDoor(block)) {
      result[key] = numeric(
        value,
        doorEncoding ?? ["east", "south", "west", "north"],
        key
      );
    } else if (key === "door_hinge_bit" && transform.mirror) {
      if (typeof value !== "boolean")
        throw new Error(`Unsupported door hinge value on ${block}`);
      result[key] = !value;
    } else if (!fixedStates.has(key) && !key.endsWith("_type")) {
      throw new Error(
        `Transform unsupported for state ${key} on ${block}; place without a transform or provide a supported block`
      );
    }
  }
  return result;
}
