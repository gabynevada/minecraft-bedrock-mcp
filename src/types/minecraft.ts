/**
 * Minecraft operations exposed by the HTTP bridge adapters.
 * Adapters explicitly implement these interfaces; tools depend only on this
 * runtime contract and never on the native behavior-pack scripting handles.
 */

import type {
  BlockWriteBatchOptions,
  BlockWriteOperation,
  BlockWriteReceipt,
} from "./block-writes.js";

// ─── Geometry ────────────────────────────────────────────────────────────────

/** A three-dimensional world location or vector. */
export interface Vector3 {
  x: number;
  y: number;
  z: number;
}

// ─── Weather ─────────────────────────────────────────────────────────────────

/** Weather names accepted by the world adapter; commands normalize them to lowercase. */
export enum WeatherType {
  /** Clear weather. */
  Clear = "Clear",
  /** Rain. */
  Rain = "Rain",
  /** Rain and thunder. */
  Thunder = "Thunder",
}

// ─── Game mode ───────────────────────────────────────────────────────────────

/** Game modes accepted by the player adapter; command serialization uses lowercase. */
export enum GameMode {
  Adventure = "Adventure",
  Creative = "Creative",
  Spectator = "Spectator",
  Survival = "Survival",
}

// ─── Player abilities ────────────────────────────────────────────────────────

/** Player abilities accepted by the Bedrock ability command. */
export enum AbilityType {
  Mayfly = "mayfly",
  Mute = "mute",
  Worldbuilder = "worldbuilder",
}

// ─── Command execution ───────────────────────────────────────────────────────

/** Optional command execution settings for runtime adapters. */
export interface CommandOptions {
  /** If true, return immediately without waiting for a Minecraft response. */
  noResponse?: boolean;
  /** Command response timeout, in milliseconds. */
  timeout?: number;
  /** Override the command request version. */
  version?: string | number;
}

/** Command result. Negative statusCode means failure; extra structured fields are allowed. */
export interface CommandResult {
  /** Negative means the command failed. */
  statusCode: number;
  /** Human-readable status / command output text. */
  statusMessage: string;
  /** Extra structured data for rich commands (optional). */
  [key: string]: unknown;
}

// ─── Block write options ─────────────────────────────────────────────────────

/** Native set-block placement modes. */
export enum SetBlockMode {
  Destroy = "destroy",
  Keep = "keep",
  Replace = "replace",
}

/** Native fill placement modes. */
export enum FillBlocksMode {
  Destroy = "destroy",
  Hollow = "hollow",
  Keep = "keep",
  Outline = "outline",
  Replace = "replace",
}

/** Options for a single native block write. */
export interface SetBlockOptions {
  states?: Record<string, string | number | boolean>;
  mode?: string;
}

/** Options for native fill operations. */
export interface FillBlocksOptions {
  states?: Record<string, string | number | boolean>;
  mode?: string;
  replaceBlock?: unknown;
}

/** Top solid block and its world location. */
export interface TopSolidBlockResult {
  /** Block identifier (includes the minecraft namespace). */
  blockName: string;
  location: Vector3;
}

// ─── Player ──────────────────────────────────────────────────────────────────

/** Position and rotation returned by a native player query. */
export interface PlayerQueryResult {
  /** Horizontal (yaw) rotation in degrees. */
  yRot: number;
  /** Vertical (pitch) rotation in degrees. */
  xRot: number;
  /** Same-tick location and dimension when supplied by the current pack. */
  dimension?: string;
  location?: Vector3;
}

/** Title fade-in, stay and fade-out durations in game ticks. */
export interface TitleTimeOptions {
  fadeIn: number;
  stay: number;
  fadeOut: number;
}

/** Optional subtitle and title timing. */
export interface TitleDisplayOptions {
  subtitle?: string;
  times?: TitleTimeOptions;
}

/** Player-scoped display operations, implemented through Bedrock commands. */
export interface ScreenDisplay {
  readonly isValid: boolean;
  setTitle(title: string, options?: TitleDisplayOptions): Promise<void>;
  updateSubtitle(subtitle: string): Promise<void>;
  setActionBar(text: string): Promise<void>;
  setTitleDuration(options: TitleTimeOptions): Promise<void>;
  clearTitle(): Promise<void>;
  resetTitle(): Promise<void>;
}

/** One inventory slot, as returned by {@link Player.getInventory}. */
export interface PlayerInventoryItem {
  slot: number;
  typeId: string;
  amount: number;
  nameTag?: string;
}

/** Connected player operations implemented by PackPlayerAdapter. */
export interface Player {
  // ── Identity / state ──────────────────────────────────────────────────────
  readonly name: string;
  readonly rawName: string;
  readonly uniqueId: string | number | null;
  readonly uuid: string | null;
  readonly deviceId: string | null;
  /** Server-provided Xbox identity when available. */
  readonly xuid: string | null | undefined;
  readonly isValid: boolean;
  readonly isLoaded: boolean;
  readonly isLocalPlayer: boolean;
  /** Player-scoped title, subtitle and action-bar display. */
  readonly onScreenDisplay: ScreenDisplay;

  // ── Queries ───────────────────────────────────────────────────────────────
  getLocation(): Promise<Vector3>;
  query(): Promise<PlayerQueryResult>;
  getTags(): Promise<string[]>;
  hasTag(tag: string): Promise<boolean>;
  getPing(): Promise<number | null>;
  getAbilities(): Promise<Record<string, boolean>>;
  getInventory(): Promise<PlayerInventoryItem[]>;

  // ── Mutations ─────────────────────────────────────────────────────────────
  sendMessage(message: string): Promise<void>;
  giveItem(itemId: string, amount?: number, options?: unknown): Promise<void>;
  setGameMode(mode?: { toString(): string }): Promise<void>;
  addLevel(level: number): Promise<void>;
  updateAbility(ability: { toString(): string }, value: boolean): Promise<void>;
  teleport(
    x: number,
    y: number,
    z: number,
    yRot?: number,
    xRot?: number
  ): Promise<void>;
  setRotation(yRot: number, xRot?: number): Promise<void>;
}

// ─── Scoreboard ──────────────────────────────────────────────────────────────

/** Scoreboard display slots. */
export enum DisplaySlotId {
  BelowName = "belowname",
  List = "list",
  Sidebar = "sidebar",
}

/** Scoreboard sort order. */
export enum ObjectiveSortOrder {
  Ascending = "ascending",
  Descending = "descending",
}

/**
 * A scoreboard objective handle. `src/tools/core/system.ts` only calls
 * `.toJSON()` on these; `PackScoreboardAdapter` returns
 * `{ id, displayName, toJSON() }`.
 */
export interface ScoreboardObjective {
  id: string;
  displayName: string;
  toJSON(): Record<string, unknown>;
}

/** One entry returned by {@link Scoreboard.getScores}. */
export interface ScoreboardScore {
  objective: string;
  score: number;
}

/**
 * World scoreboard. Members below are those referenced by
 * `src/tools/core/system.ts` and implemented by `PackScoreboardAdapter`.
 */
export interface Scoreboard {
  getObjectives(): Promise<ScoreboardObjective[]>;
  addObjective(
    id: string,
    displayName?: string
  ): Promise<ScoreboardObjective | null>;
  removeObjective(id: string): Promise<boolean>;
  getScore(player: string, objectiveId: string): Promise<number>;
  setScore(player: string, objectiveId: string, score: number): Promise<number>;
  addScore(player: string, objectiveId: string, score: number): Promise<number>;
  removeScore(
    player: string,
    objectiveId: string,
    score: number
  ): Promise<number>;
  resetScore(player: string, objectiveId?: string): Promise<void>;
  setDisplay(
    displaySlot: { toString(): string },
    objectiveId?: string,
    sortOrder?: { toString(): string }
  ): Promise<void>;
  getScores(player: string): Promise<ScoreboardScore[]>;
}

// ─── Rich scripting-API operations ───────────────────────────────────────────

/**
 * Result of a rich pack operation (effect/entity/block-query/sound/persist).
 * Mirrors `TaskResult` in {@link file://./../transport/pack-bridge.ts}:
 * `statusCode < 0` means the operation failed; `data` carries the op-specific
 * payload. Implemented by the `*Op` methods on `PackWorldAdapter`.
 */
export interface PackOpResult {
  statusCode: number;
  statusMessage: string;
  data?: unknown;
}

export interface EffectOpArgs {
  op: "add" | "list" | "remove" | "clear";
  playerName: string;
  effect?: string;
  duration?: number;
  amplifier?: number;
  showParticles?: boolean;
}

export interface EntityOpArgs {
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
  location?: Vector3;
  maxDistance?: number;
  /** Internal scan bounds. X/Z maxima are exclusive, Y is inclusive. */
  sceneBounds?: { min: Vector3; max: Vector3 };
  closest?: number;
  tags?: string[];
  tagName?: string;
}

export interface BlockQueryOpArgs {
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
  locations?: Vector3[];
  from?: Vector3;
  to?: Vector3;
  blockType?: string;
  compact?: boolean;
  columns?: Array<{ x: number; z: number }>;
  yMax?: number;
  /** view: camera eye + orthonormal basis and frustum, one ray per pixel. */
  eye?: Vector3;
  forward?: Vector3;
  right?: Vector3;
  up?: Vector3;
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

export interface SoundOpArgs {
  op: "play_player" | "play_world";
  playerName?: string;
  sound: string;
  volume?: number;
  pitch?: number;
  location?: Vector3;
}

export interface BiomeOpArgs {
  op: "list" | "get" | "locate";
  playerName?: string;
  location?: Vector3;
  dimension?: string;
  biome?: string;
  size?: number;
}

export interface PersistOpArgs {
  op: "get" | "set" | "delete" | "list_keys";
  scope: "world" | "player";
  key?: string;
  value?: string | number | boolean;
  playerName?: string;
}

// ─── World ───────────────────────────────────────────────────────────────────

/** Connected world operations supplied to tools through setWorld. */
export interface World {
  // ── Properties ────────────────────────────────────────────────────────────
  readonly name: string;
  readonly connectedAt: Date | number | null;
  readonly averagePing: number | null;
  readonly maxPlayers: number | null;
  readonly isValid: boolean;
  readonly localPlayer: Player | null;
  readonly scoreboard: Scoreboard;

  // ── Commands & messaging ──────────────────────────────────────────────────
  runCommand(command: string, options?: CommandOptions): Promise<CommandResult>;
  sendMessage(message: string, target?: string): Promise<void>;

  // ── Players ───────────────────────────────────────────────────────────────
  getPlayers(): Promise<Player[]>;

  // ── Time & weather ────────────────────────────────────────────────────────
  setTimeOfDay(time: number): Promise<void>;
  getDay(): Promise<number>;
  setWeather(
    weatherType: WeatherType | { toString(): string },
    duration?: number
  ): Promise<void>;
  getWeather(): Promise<WeatherType | string>;

  // ── World queries ─────────────────────────────────────────────────────────
  getTopSolidBlock(location?: Vector3): Promise<TopSolidBlockResult>;

  // ── Blocks (native pack writes) ─────────────────────────────────────────
  setBlock(
    location: Vector3,
    blockId: string,
    options?: SetBlockOptions
  ): Promise<void>;
  fillBlocks(
    from: Vector3,
    to: Vector3,
    blockId: string,
    options?: FillBlocksOptions
  ): Promise<number>;
  /** Ordered, bounded writes. Older adapters may omit this capability. */
  writeBlocks?(
    operations: BlockWriteOperation[],
    options?: BlockWriteBatchOptions
  ): Promise<BlockWriteReceipt[]>;

  // ── Rich scripting-API operations (pack mode only) ────────────────────────
  effectOp(args: EffectOpArgs): Promise<PackOpResult>;
  entityOp(args: EntityOpArgs): Promise<PackOpResult>;
  readonly supportsGuardedWrites?: boolean;
  readonly supportsSmallWriteBatches?: boolean;
  /** Changes on every dispatch, mutation enqueue, disconnect and registration. */
  readonly readEpoch?: number;
  readonly supportsRegionReads?: boolean;
  readonly supportsRegionRanges?: boolean;
  readonly supportsCompactReads?: boolean;
  blockQueryOp(args: BlockQueryOpArgs): Promise<PackOpResult>;
  soundOp(args: SoundOpArgs): Promise<PackOpResult>;
  persistOp(args: PersistOpArgs): Promise<PackOpResult>;
  biomeOp(args: BiomeOpArgs): Promise<PackOpResult>;
}
