/**
 * Local Minecraft Bedrock type surface.
 *
 * These interfaces replace the `socket-be` npm package as the type provider for
 * this codebase. `socket-be` is being removed entirely; nothing in the tool /
 * util / test layer ever depended on socket-be's *runtime* — the tools were
 * only ever duck-typed against it and the real runtime implementations are the
 * adapter classes in {@link file://./../transport/pack-bridge.ts}:
 *
 *   - `PackWorldAdapter`      implements {@link World}
 *   - `PackAgentAdapter`      implements {@link Agent}
 *   - `PackPlayerAdapter`     implements {@link Player}
 *   - `PackScoreboardAdapter` implements {@link Scoreboard}
 *
 * Those adapters are the source of truth for the actual contract. The shapes
 * below were extracted from socket-be's `index.d.cts` declarations, then
 * narrowed to *only* the members the codebase actually references (plus what
 * the pack adapters implement). A few return/parameter types are intentionally
 * widened relative to socket-be so that both the socket-be-derived call sites
 * and the pack adapters remain structurally assignable (noted inline).
 *
 * server-pack.ts passes the adapters in via `as unknown as World` /
 * `as unknown as Agent`, so exact nominal identity is not required — only
 * structural compatibility with the members listed here.
 */

// ─── Geometry ────────────────────────────────────────────────────────────────

/**
 * A 3D vector / world location. Mirrors `@minecraft/server`'s `Vector3` (which
 * socket-be re-exported). Used for player/agent locations and block targets.
 */
export interface Vector3 {
  x: number;
  y: number;
  z: number;
}

// ─── Weather ─────────────────────────────────────────────────────────────────

/**
 * Weather condition for a world.
 *
 * Extracted from socket-be's `WeatherType` enum. `src/tools/core/world.ts`
 * references `WeatherType.Clear`, `WeatherType.Rain`, and `WeatherType.Thunder`
 * and passes the value to `World.setWeather()`. The string values match
 * socket-be (and `@minecraft/server`) exactly so command building / any string
 * coercion (`PackWorldAdapter` lowercases `String(weatherType)`) keeps working.
 */
export enum WeatherType {
  /** Clear weather. */
  Clear = "Clear",
  /** Rain. */
  Rain = "Rain",
  /** Rain and thunder. */
  Thunder = "Thunder",
}

// ─── Agent directions ────────────────────────────────────────────────────────

/**
 * Direction an agent acts/moves in. Extracted from socket-be's `AgentDirection`
 * enum (string values identical). `Agent` methods accept this OR anything with
 * a `toString()` (the pack adapter only needs `String(direction)`), which keeps
 * the `args.direction as AgentDirection` call sites in `src/tools/core/agent.ts`
 * structurally valid.
 */
export enum AgentDirection {
  Up = "up",
  Down = "down",
  Forward = "forward",
  Back = "back",
  Left = "left",
  Right = "right",
}

/** Anything an agent direction can be passed as (enum value or stringifiable). */
export type AgentDirectionLike = AgentDirection | { toString(): string };

// ─── Game mode ───────────────────────────────────────────────────────────────

/**
 * A world / player game mode. Extracted from socket-be's `GameMode` enum
 * (string values identical, including the lowercase deprecated aliases — the
 * codebase's `PlayerTool.normalizeGameMode` returns the lowercase members,
 * which is the string form Minecraft's `/gamemode` command expects). Passed to
 * `Player.setGameMode()`, which only needs `String(mode)`.
 */
export enum GameMode {
  Adventure = "Adventure",
  /** @deprecated Renamed to `Adventure` */
  adventure = "adventure",
  Creative = "Creative",
  /** @deprecated Renamed to `Creative` */
  creative = "creative",
  Spectator = "Spectator",
  /** @deprecated Renamed to `Spectator` */
  spectator = "spectator",
  Survival = "Survival",
  /** @deprecated Renamed to `Survival` */
  survival = "survival",
}

// ─── Player abilities ────────────────────────────────────────────────────────

/**
 * A toggleable player ability. Extracted from socket-be's `AbilityType` enum
 * (string values identical). `src/tools/core/player.ts` passes
 * `args.ability as AbilityType` into `Player.updateAbility()`.
 */
export enum AbilityType {
  Mayfly = "mayfly",
  Mute = "mute",
  Worldbuilder = "worldbuilder",
}

// ─── Command execution ───────────────────────────────────────────────────────

/**
 * Options accepted by {@link World.runCommand}. Extracted from socket-be's
 * `CommandOptions`. `src/utils/integration/ensure-loaded.ts` passes
 * `{ timeout: 2000 }`.
 */
export interface CommandOptions {
  /** If true, return immediately without waiting for a Minecraft response. */
  noResponse?: boolean;
  /** Command response timeout, in milliseconds. */
  timeout?: number;
  /** Override the command request version. */
  version?: string | number;
}

/**
 * Result of running a command. Extracted from socket-be's `CommandResult<T>`
 * (there `statusCode` is the `CommandStatusCode` enum; the codebase only ever
 * reads it as a `number` — `statusCode < 0` means failure — so it is typed as
 * `number` here). Extra command-specific fields may also be present, hence the
 * index signature. `PackWorldAdapter.runCommand` returns exactly this shape
 * (`{ statusCode, statusMessage, data? }`).
 */
export interface CommandResult {
  /** Negative means the command failed. */
  statusCode: number;
  /** Human-readable status / command output text. */
  statusMessage: string;
  /** Extra structured data for rich commands (optional). */
  [key: string]: unknown;
}

// ─── Block write options ─────────────────────────────────────────────────────

/**
 * Placement mode for {@link World.setBlock}. Extracted from socket-be's
 * `SetBlockMode` enum (string values identical — they are the literal
 * `/setblock` oldBlockHandling tokens). `src/tools/core/blocks.ts` casts
 * `args.mode as SetBlockMode`.
 */
export enum SetBlockMode {
  Destroy = "destroy",
  Keep = "keep",
  Replace = "replace",
}

/**
 * Fill mode for {@link World.fillBlocks}. Extracted from socket-be's
 * `FillBlocksMode` enum (string values identical — the literal `/fill`
 * tileName tokens). `src/tools/core/blocks.ts` references `FillBlocksMode`
 * members `Destroy` / `Hollow` / `Keep` / `Outline`.
 */
export enum FillBlocksMode {
  Destroy = "destroy",
  Hollow = "hollow",
  Keep = "keep",
  Outline = "outline",
  Replace = "replace",
}

/**
 * Options for {@link World.setBlock}. Extracted from socket-be's
 * `SetBlockOptions`. Kept loose since the build path passes block IDs only.
 */
export interface SetBlockOptions {
  states?: Record<string, string | number | boolean>;
  mode?: string;
}

/**
 * Options for {@link World.fillBlocks}. Extracted from socket-be's
 * `FillBlocksOptions` union, simplified to the fields the build path may use.
 */
export interface FillBlocksOptions {
  states?: Record<string, string | number | boolean>;
  mode?: string;
  replaceBlock?: unknown;
}

/** Result of {@link World.getTopSolidBlock}. From socket-be's `TopSolidBlockResult`. */
export interface TopSolidBlockResult {
  /** Block identifier (socket-be omits the namespace; pack mode includes it). */
  blockName: string;
  location: Vector3;
}

// ─── Player ──────────────────────────────────────────────────────────────────

/**
 * Result of {@link Player.query}. Subset of socket-be's `QueryTargetResult`
 * actually read by `src/tools/core/player.ts` (rotation only). The pack
 * adapter (`PackPlayerAdapter.query`) returns exactly `{ yRot, xRot }`.
 */
export interface PlayerQueryResult {
  /** Horizontal (yaw) rotation in degrees. */
  yRot: number;
  /** Vertical (pitch) rotation in degrees. */
  xRot: number;
}

/**
 * Title fade/stay timing. Extracted from socket-be's `TitleTimeOptions`
 * (all values in ticks). `src/tools/core/system.ts` builds this for
 * `ScreenDisplay.setTitle` / `ScreenDisplay.setTitleDuration`.
 */
export interface TitleTimeOptions {
  fadeIn: number;
  stay: number;
  fadeOut: number;
}

/**
 * Options for {@link ScreenDisplay.setTitle}. Extracted from socket-be's
 * `TitleDisplayOptions`. `subtitle` widened to `string` only (the call site
 * never passes a `RawMessage`).
 */
export interface TitleDisplayOptions {
  subtitle?: string;
  times?: TitleTimeOptions;
}

/**
 * A player's on-screen display (title / subtitle / action bar). Extracted
 * from socket-be's `ScreenDisplay` class, narrowed to the members
 * `src/tools/core/system.ts` calls. Message params are widened to `string`
 * (the codebase only ever passes strings).
 *
 * NOTE: `PackPlayerAdapter` does NOT currently implement `onScreenDisplay`
 * (see {@link Player.onScreenDisplay}). Kept on the interface so the existing
 * `SystemTool` UI code type-checks.
 */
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

/**
 * A connected player. Members below are those referenced by
 * `src/tools/core/player.ts` / `src/tools/core/world.ts` /
 * `src/tools/core/system.ts`, and implemented by `PackPlayerAdapter`.
 *
 * Note: socket-be types `uniqueId` as `number`; `PackPlayerAdapter` exposes it
 * as `string`. The codebase only echoes it into a data object, so it is widened
 * to `string | number` for structural compatibility with both.
 */
export interface Player {
  // ── Identity / state ──────────────────────────────────────────────────────
  readonly name: string;
  readonly rawName: string;
  readonly uniqueId: string | number;
  readonly uuid: string;
  readonly deviceId: string;
  /** Only defined on a Bedrock server (may be `undefined` in socket-be). */
  readonly xuid: string | undefined;
  readonly isValid: boolean;
  readonly isLoaded: boolean;
  readonly isLocalPlayer: boolean;
  /**
   * On-screen title/subtitle/action-bar display. From socket-be's
   * `Player.onScreenDisplay`. Referenced by `src/tools/core/system.ts`.
   *
   * NOTE: not implemented by `PackPlayerAdapter` — accessing it at runtime in
   * pack mode will currently be `undefined`. The orchestrator must wire a
   * ScreenDisplay adapter (title/actionbar via commands) into the pack
   * player for `SystemTool`'s UI actions to work in pack mode.
   */
  readonly onScreenDisplay: ScreenDisplay;

  // ── Queries ───────────────────────────────────────────────────────────────
  getLocation(): Promise<Vector3>;
  query(): Promise<PlayerQueryResult>;
  getTags(): Promise<string[]>;
  hasTag(tag: string): Promise<boolean>;
  getPing(): Promise<number>;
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

/**
 * Scoreboard display slot. Extracted from socket-be's `DisplaySlotId` enum
 * (string values identical — the literal `/scoreboard objectives setdisplay`
 * slot tokens). `src/tools/core/system.ts` casts `args.display_slot as
 * DisplaySlotId` into `Scoreboard.setDisplay()`.
 */
export enum DisplaySlotId {
  BelowName = "belowname",
  List = "list",
  Sidebar = "sidebar",
}

/**
 * Scoreboard sort order. Extracted from socket-be's `ObjectiveSortOrder` enum
 * (string values identical). `src/tools/core/system.ts` casts
 * `args.sort_order as ObjectiveSortOrder` into `Scoreboard.setDisplay()`.
 */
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

// ─── Agent ───────────────────────────────────────────────────────────────────

/**
 * The in-world build/automation agent. Members below are those referenced by
 * `src/tools/core/agent.ts` and implemented by `PackAgentAdapter`.
 *
 * The pack adapter's rich query methods (`inspect`, `detect`, `getItemDetail`,
 * `getItemCount`, `getItemSpace`, `getLocation`) return structured data, unlike
 * socket-be's `Promise<void>` — the wider, data-returning signatures here match
 * the runtime adapter and how `AgentTool` consumes the results.
 */
export interface Agent {
  move(direction: AgentDirectionLike): Promise<void>;
  turn(direction: AgentDirectionLike): Promise<void>;
  /** No-arg form teleports the agent to the player's location. */
  teleport(coords?: Vector3): Promise<void>;
  attack(direction: AgentDirectionLike): Promise<void>;
  destroyBlock(direction: AgentDirectionLike): Promise<void>;
  placeBlock(direction: AgentDirectionLike, slot: number): Promise<void>;
  inspect(direction: AgentDirectionLike): Promise<Record<string, unknown>>;
  detect(direction: AgentDirectionLike): Promise<boolean>;
  getLocation(): Promise<Vector3>;
  collect(itemId: string): Promise<void>;
  dropItem(
    direction: AgentDirectionLike,
    slot: number,
    amount: number
  ): Promise<void>;
  dropAllItems(direction: AgentDirectionLike): Promise<void>;
  getItemDetail(slot: number): Promise<Record<string, unknown>>;
  getItemCount(slot: number): Promise<number>;
  getItemSpace(slot: number): Promise<number>;
  setItem(
    slot: number,
    itemId: string,
    amount: number,
    data: number
  ): Promise<void>;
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
  op: "query" | "count" | "remove" | "tag_add" | "tag_remove";
  entityType?: string;
  location?: Vector3;
  maxDistance?: number;
  closest?: number;
  tags?: string[];
  tagName?: string;
}

export interface BlockQueryOpArgs {
  op: "get" | "scan" | "find" | "heightmap";
  x?: number;
  y?: number;
  z?: number;
  locations?: Vector3[];
  from?: Vector3;
  to?: Vector3;
  blockType?: string;
  columns?: Array<{ x: number; z: number }>;
  yMax?: number;
}

export interface SoundOpArgs {
  op: "play_player" | "play_world";
  playerName?: string;
  sound: string;
  volume?: number;
  pitch?: number;
  location?: Vector3;
}

export interface PersistOpArgs {
  op: "get" | "set" | "delete" | "list_keys";
  scope: "world" | "player";
  key?: string;
  value?: string | number | boolean;
  playerName?: string;
}

// ─── World ───────────────────────────────────────────────────────────────────

/**
 * The connected Minecraft world — the central handle every tool receives via
 * `BaseTool.setSocketBEInstances(world, agent)`. Members below are those
 * referenced across `src/tools/**` and `src/utils/integration/**`, and
 * implemented by `PackWorldAdapter`.
 *
 * Compatibility notes vs. socket-be:
 *  - `connectedAt`: socket-be types it `number`; `PackWorldAdapter` returns
 *    `Date | null`. Widened to `Date | number | null` (the value is only ever
 *    echoed into a data object).
 *  - `runCommand`: socket-be returns `CommandResult<R>`; the pack adapter
 *    returns the same `{ statusCode, statusMessage, ... }` shape. Typed as
 *    `Promise<CommandResult>`. Consumers read `.statusCode` / `.statusMessage`.
 *  - `getWeather`: socket-be returns `WeatherType`; the pack adapter returns
 *    the string `"unknown"`. Widened to `WeatherType | string`.
 *  - `setBlock` / `fillBlocks`: referenced by
 *    `src/utils/integration/build-executor.ts` (socket-be path); not
 *    implemented by `PackWorldAdapter` (pack mode builds via commands), but
 *    kept on the interface so the build executor type-checks.
 */
export interface World {
  // ── Properties ────────────────────────────────────────────────────────────
  readonly name: string;
  readonly connectedAt: Date | number | null;
  readonly averagePing: number;
  readonly maxPlayers: number;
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
  queryData(type: "block" | "item" | "mob"): Promise<unknown[]>;

  // ── Blocks (socket-be build path) ─────────────────────────────────────────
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

  // ── Agent ─────────────────────────────────────────────────────────────────
  getOrCreateAgent(): Promise<Agent>;

  // ── Rich scripting-API operations (pack mode only) ────────────────────────
  effectOp(args: EffectOpArgs): Promise<PackOpResult>;
  entityOp(args: EntityOpArgs): Promise<PackOpResult>;
  blockQueryOp(args: BlockQueryOpArgs): Promise<PackOpResult>;
  soundOp(args: SoundOpArgs): Promise<PackOpResult>;
  persistOp(args: PersistOpArgs): Promise<PackOpResult>;
}
