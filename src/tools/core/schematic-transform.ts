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

/** What each `direction` of a block means. New runtimes also give a cardinal
 * direction, and any valid pair anchors the numbers: one more turns clockwise. */
function directionNames(states: States): string[] | undefined {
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

/** Two names for one state, with the values that belong together. */
interface Alias {
  legacy: string;
  modern: string;
  values: Array<readonly [string | number | boolean, string]>;
}
const facings = ["down", "up", "north", "south", "west", "east"];

/** The pack refuses a block whose two names disagree. Slabs, chests, furnaces,
 * observers, gates, pumpkins, repeaters and doors have such pairs. */
function aliasesOf(defaults: States): Alias[] {
  const facing = facings.map((name, index) => [index, name] as const);
  const candidates: Alias[] = [
    {
      legacy: "top_slot_bit",
      modern: "minecraft:vertical_half",
      values: [
        [false, "bottom"],
        [true, "top"],
      ],
    },
    {
      legacy: "facing_direction",
      modern: "minecraft:facing_direction",
      values: facing,
    },
    {
      legacy: "facing_direction",
      modern: "minecraft:cardinal_direction",
      values: facing.slice(2),
    },
    {
      legacy: "direction",
      modern: "minecraft:cardinal_direction",
      values: (directionNames(defaults) ?? []).map((name, index) => [
        index,
        name,
      ]),
    },
  ];
  return candidates.filter(({ legacy, modern, values }) =>
    values.some(
      ([old, now]) => defaults[legacy] === old && defaults[modern] === now
    )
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
  for (const { legacy, modern, values } of aliasesOf(defaults)) {
    const byModern = modern in supplied && !(legacy in supplied);
    const pair = values.find(([old, now]) =>
      byModern ? now === merged[modern] : old === merged[legacy]
    );
    if (!pair)
      throw new Error(
        `Unsupported ${byModern ? modern : legacy} value on ${block}`
      );
    if (modern in supplied && pair[1] !== supplied[modern])
      throw new Error(`Conflicting ${legacy} and ${modern} on ${block}`);
    [merged[legacy], merged[modern]] = pair;
  }
  return merged;
}
const cardinals = new Map<string, Position>([
  ["east", { x: 1, y: 0, z: 0 }],
  ["west", { x: -1, y: 0, z: 0 }],
  ["south", { x: 0, y: 0, z: 1 }],
  ["north", { x: 0, y: 0, z: -1 }],
  ["up", { x: 0, y: 1, z: 0 }],
  ["down", { x: 0, y: -1, z: 0 }],
]);
/** Left and right as a mirror swaps them. */
const mirroredCorners = new Map([
  ["none", "none"],
  ["inner_left", "inner_right"],
  ["inner_right", "inner_left"],
  ["outer_left", "outer_right"],
  ["outer_right", "outer_left"],
]);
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
  "in_wall_bit",
  "locked",
  "repeater_delay",
  "output_lit_bit",
  "output_subtract_bit",
  "end_portal_eye_bit",
  "extinguished",
  "sculk_sensor_phase",
  "damage",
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
    const source = cardinals.get(direction);
    if (!source)
      throw new Error(`Unsupported direction ${direction} on ${block}`);
    const result = vector(source, transform);
    return [...cardinals].find(
      ([, p]) => p.x === result.x && p.y === result.y && p.z === result.z
    )![0];
  };
  const numeric = (value: unknown, meanings: string[], key: string): number => {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      !meanings[value]
    )
      throw new Error(`Unsupported ${key} value on ${block}`);
    return meanings.indexOf(rotateDirection(meanings[value]!));
  };
  const result = { ...states };
  const names = directionNames(states);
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
      result[key] = numeric(value, facings, key);
    } else if (key === "weirdo_direction" && block.endsWith("_stairs")) {
      result[key] = numeric(value, ["east", "west", "south", "north"], key);
    } else if (key === "minecraft:corner" && block.endsWith("_stairs")) {
      const swapped = mirroredCorners.get(String(value));
      if (!swapped)
        throw new Error(
          `Unsupported stair corner ${String(value)} on ${block}`
        );
      // Left/right are relative to facing: rotations preserve handedness,
      // while reflection reverses it for both inner and outer corners.
      result[key] = transform.mirror ? swapped : value;
    } else if (key === "direction" && (names || isDoor(block))) {
      result[key] = numeric(
        value,
        names ?? ["east", "south", "west", "north"],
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
