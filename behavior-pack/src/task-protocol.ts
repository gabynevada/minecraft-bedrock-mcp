// Generated from src/transport/task-protocol.ts by scripts/sync-pack-sources.mjs. Do not edit.
/** Canonical wire contract. The pack build generates the flat deployment copy. */
import type { JobTask } from "./job-protocol.js";
import type { AgentTask } from "./agent-protocol.js";
import type { TaskBlockWriteBatchOp } from "./block-writes.js";
export type { TaskBlockWriteBatchOp } from "./block-writes.js";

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
  /** Duration in seconds (converted to ticks pack-side). */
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
    | "defaults"
    | "describe"
    | "catalog";
  /** Optional full-volume proof alongside the first compact slice. */
  probeUniform?: boolean;
  probeSparse?: boolean;
  /** Readiness requirement for this fixed-camera row batch. */
  guard?: { from: Vec3; to: Vec3 };
  blockTypes?: string[];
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

export interface TaskScoreboardOp {
  type: "scoreboardOp";
  id: string;
  op: "getObjectives" | "getScore" | "getScores";
  objectiveId?: string;
  player?: string;
}

export interface TaskBiomeOp {
  type: "biomeOp";
  id: string;
  op: "list" | "get" | "locate";
  /** get/locate: origin is this player's location and dimension. */
  playerName?: string;
  /** get/locate: explicit origin when no player is given. */
  location?: Vec3;
  dimension?: string;
  /** locate: full biome id, e.g. minecraft:cherry_grove. */
  biome?: string;
  /** locate: horizontal edge of the search box, centred on the origin. */
  size?: number;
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
  | TaskBiomeOp;

// ─── Rich operation result shapes (data field of TaskResult) ─────────────────

export interface EffectInfo {
  type: string;
  duration: number;
  amplifier: number;
}

export interface EntityInfo {
  id: string;
  typeId: string;
  location: Vec3;
  nameTag: string;
}

export interface BlockInfo {
  x: number;
  y: number;
  z: number;
  block: string;
  states: Record<string, string | number | boolean>;
}

export interface TaskResult {
  id: string;
  statusCode: number;
  statusMessage: string;
  /** Extra structured data for rich operations (playerOp, dimQuery). */
  data?: unknown;
  detailUnavailable?: boolean;
  /** The pack stopped this batch before invoking this specific task. */
  notStarted?: boolean;
  /** Handler wall time, including cooperative yields; not exclusive CPU. */
  executionMs?: number;
}

export interface PackPlayer {
  name: string;
  xuid: string | null;
  isLocalPlayer: boolean;
  isValid: boolean;
  isLoaded: boolean;
  rawName: string;
  uniqueId: string | null;
  uuid: string | null;
  deviceId: string | null;
}

export const PACK_REVISION = 2;
export const PACK_LIMITS = {
  resultBytes: 8 * 1024 * 1024,
  results: 512,
  roster: 256,
  controlBytes: 512 * 1024,
} as const;

export interface HelloResponse {
  agentEventToken?: string;
  protocolRevision?: number;
  capabilities?: PackCapabilities;
  limits?: typeof PACK_LIMITS;
}

/** Both endpoints must support the full revision before enabling it. */
export function supportsRevision(
  body: Pick<HelloResponse, "protocolRevision" | "limits">
) {
  return (
    body.protocolRevision === PACK_REVISION &&
    (Object.keys(PACK_LIMITS) as (keyof typeof PACK_LIMITS)[]).every(
      (key) => body.limits?.[key] === PACK_LIMITS[key]
    )
  );
}

export interface HelloBody {
  generation?: string;
  protocolRevision?: number;
  limits?: typeof PACK_LIMITS;
  rosterRevision?: number;
  agentGeneration?: string;
  capabilities?: Partial<PackCapabilities>;
  packVersion: string;
  worldName: string;
  localPlayer: PackPlayer | null;
  players: PackPlayer[];
}

export interface EventBody {
  generation?: string;
  rosterRevision?: number;
  player?: PackPlayer;
  type: "playerJoin" | "playerUpdate" | "playerLeave" | "chat";
  playerName?: string;
  sender?: string;
  message?: string;
}

export const PACK_CAPABILITIES = {
  simulatedPlayer: true,
  biomes: true,
  bulkBlockWrites: true,
  smallWriteBatches: true,
  guardedWrites: true,
  ownedEntityGroups: true,
  blockWriteModes: true,
  regionReadiness: true,
  regionReads: true,
  regionRanges: true,
  uniformRegions: true,
  sparseRegions: true,
  guardedViews: true,
  materialDefaults: true,
  compactReads: true,
  agentEvents: true,
  jobEvents: true,
  resultReceipts: true,
  readDispatch: true,
  initialReadDispatch: true,
} satisfies Record<string, boolean>;
export type PackCapabilities = Record<keyof typeof PACK_CAPABILITIES, boolean>;

/** Missing flags, malformed values and incomplete feature combinations
 * select legacy behavior on every registration. */
export function negotiateCapabilities(
  raw: Partial<PackCapabilities> = {},
  worldGeneration = false
): PackCapabilities {
  const c = {} as PackCapabilities;
  for (const key of Object.keys(
    PACK_CAPABILITIES
  ) as (keyof PackCapabilities)[])
    c[key] = raw?.[key] === true;
  c.smallWriteBatches &&= c.bulkBlockWrites;
  c.guardedWrites &&= c.bulkBlockWrites;
  c.regionRanges &&= c.regionReads;
  c.uniformRegions &&= c.regionReads;
  c.sparseRegions &&= c.uniformRegions;
  c.guardedViews &&= c.compactReads && c.regionReadiness;
  c.jobEvents &&= c.agentEvents;
  c.readDispatch &&= (worldGeneration || c.simulatedPlayer) && c.resultReceipts;
  c.initialReadDispatch &&= c.readDispatch;
  return c;
}

export interface BlockDefaults {
  block: string;
  states: BlockInfo["states"];
}
export interface UniformRegion {
  offset: 0;
  count: number;
  uniform: BlockDefaults;
}
export interface SparseRegion {
  offset: 0;
  count: number;
  base: BlockDefaults;
  exceptions: Array<[number, BlockDefaults]>;
}
export interface PackMetrics {
  generation?: string;
  rosterRevision?: number;
  players?: PackPlayer[];
  tickIntervalsMs: number[];
  work?: {
    activeJobs: number;
    bufferedOperations: number;
    bufferedBytes: number;
    yields: number;
    compactedReceipts?: number;
    expiredReceipts?: number;
  };
}
export interface ReadDispatch {
  generation: string;
  dispatchId: string;
  tasks: TaskBlockQueryOp[];
}
export interface PollResponse {
  dispatch?: ReadDispatch;
  tasks: Task[];
  connected: boolean;
}
