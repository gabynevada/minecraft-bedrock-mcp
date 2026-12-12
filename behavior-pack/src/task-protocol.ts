/** Wire types for bridge task dispatch. Keep aligned with src/transport/pack-bridge.ts. */
import type { JobTask } from "./job-protocol.js";
import type { AgentTask } from "./agent-protocol.js";
import type { BiomeTask } from "./biome-ops.js";

export interface TaskCmd {
  type: "cmd";
  id: string;
  cmd: string;
}

export interface TaskPlayerOp {
  type: "playerOp";
  id: string;
  op:
    | "getLocation"
    | "query"
    | "getTags"
    | "getPing"
    | "getAbilities"
    | "getInventory";
  playerName: string;
}

export interface TaskDimQuery {
  type: "dimQuery";
  id: string;
  query: "getTopSolidBlock";
  x: number;
  z: number;
  yMax?: number;
}

export interface TaskWorldOp {
  type: "worldOp";
  id: string;
  op: "getTime";
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface TaskEffectOp {
  type: "effectOp";
  id: string;
  op: "add" | "list" | "remove" | "clear";
  playerName: string;
  effect?: string;
  duration?: number;
  amplifier?: number;
  showParticles?: boolean;
}

export interface TaskEntityOp {
  type: "entityOp";
  id: string;
  op:
    | "query"
    | "count"
    | "remove"
    | "tag_add"
    | "tag_remove"
    | "spawn_owned"
    | "group_query"
    | "group_remove";
  /** Server-derived authenticated principal; never a public tool argument. */
  owner?: string;
  groupId?: string;
  positions?: Array<{ x: number; y: number; z: number }>;
  entityType?: string;
  location?: Vec3;
  maxDistance?: number;
  /** Internal scan bounds. X/Z maxima are exclusive, Y is inclusive. */
  sceneBounds?: { min: Vec3; max: Vec3 };
  closest?: number;
  tags?: string[];
  tagName?: string;
}

export interface TaskBlockQueryOp {
  type: "blockQueryOp";
  id: string;
  op:
    | "get"
    | "scan"
    | "scan_region"
    | "find"
    | "heightmap"
    | "view"
    | "loaded"
    | "describe"
    | "catalog";
  prefix?: string;
  /** scan_region: x-fastest linear slice; catalog: result offset. */
  offset?: number;
  /** Optional sorted [relative offset, length] runs within this slice. */
  ranges?: [number, number][];
  /** scan_region: at most 2048 cells in this slice. */
  count?: number;
  x?: number;
  y?: number;
  z?: number;
  locations?: Vec3[];
  from?: Vec3;
  to?: Vec3;
  blockType?: string;
  compact?: boolean;
  columns?: Array<{ x: number; z: number }>;
  yMax?: number;
  /** view: camera eye + orthonormal basis and frustum, one ray per pixel. */
  eye?: Vec3;
  forward?: Vec3;
  right?: Vec3;
  up?: Vec3;
  /** view: tan(half FOV) horizontally / vertically. */
  tanX?: number;
  tanY?: number;
  /** view: full frame size in rays; this task casts rows [rowStart, rowEnd). */
  width?: number;
  height?: number;
  rowStart?: number;
  rowEnd?: number;
  maxDistance?: number;
}

export interface TaskSoundOp {
  type: "soundOp";
  id: string;
  op: "play_player" | "play_world";
  playerName?: string;
  sound: string;
  volume?: number;
  pitch?: number;
  location?: Vec3;
}

export interface TaskPersistOp {
  type: "persistOp";
  id: string;
  op: "get" | "set" | "delete" | "list_keys";
  scope: "world" | "player";
  key?: string;
  value?: string | number | boolean;
  playerName?: string;
}

export interface TaskBlockWriteOp {
  type: "blockWriteOp";
  id: string;
  op: "set" | "fill";
  blockId: string;
  blockStates?: Record<string, string | number | boolean>;
  mode?: "replace" | "keep" | "destroy" | "hollow" | "outline";
  location?: Vec3;
  from?: Vec3;
  to?: Vec3;
}

export interface TaskBlockWriteBatchOp {
  requireLoaded?: boolean;
  type: "blockWriteBatchOp";
  id: string;
  operations: Array<{
    from: Vec3;
    to: Vec3;
    blockId: string;
    states?: Record<string, string | number | boolean>;
  }>;
  stopOnError: boolean;
}

export interface TaskScoreboardOp {
  type: "scoreboardOp";
  id: string;
  op: "getObjectives" | "getScore" | "getScores";
  objectiveId?: string;
  player?: string;
}

export type Task =
  | JobTask
  | AgentTask
  | TaskCmd
  | TaskPlayerOp
  | TaskDimQuery
  | TaskWorldOp
  | TaskEffectOp
  | TaskEntityOp
  | TaskBlockQueryOp
  | TaskSoundOp
  | TaskPersistOp
  | TaskBlockWriteOp
  | TaskBlockWriteBatchOp
  | TaskScoreboardOp
  | BiomeTask;

export interface TaskResult {
  id: string;
  statusCode: number;
  statusMessage: string;
  data?: unknown;
  detailUnavailable?: boolean;
}
