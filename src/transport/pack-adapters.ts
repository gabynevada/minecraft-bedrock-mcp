import { randomUUID } from "node:crypto";
import type {
  PackBridge,
  PackPlayer,
  TaskDimQuery,
  TaskBlockWriteOp,
  TaskResult,
  TaskEffectOp,
  TaskEntityOp,
  TaskBlockQueryOp,
  TaskSoundOp,
  TaskPersistOp,
  TaskBiomeOp,
  Vec3,
} from "./pack-bridge.js";
import { PackTaskError } from "./pack-errors.js";
import {
  BLOCK_WRITE_BATCH_LIMIT,
  validWriteBatch,
  type BlockWriteOperation,
  type BlockWriteReceipt,
  type BlockWriteBatchOptions,
} from "../types/block-writes.js";
import type {
  World,
  Player,
  ScreenDisplay,
  Scoreboard,
  CommandResult,
  SetBlockOptions,
  FillBlocksOptions,
  TitleTimeOptions,
  ScoreboardObjective,
} from "../types/minecraft.js";
import {
  RegionNotLoadedError,
  UncertainBlockWriteError,
} from "../utils/integration/write-errors.js";

/** A delivered native error must remain an error through typed adapters. */
function requireSuccess(result: TaskResult): TaskResult {
  if (result.statusCode < 0) throw new Error(result.statusMessage);
  return result;
}

/** Missing read data is unavailable, never an invented world value. */
function requireData<T>(result: TaskResult): T {
  requireSuccess(result);
  if (result.data === undefined || result.data === null)
    throw new Error(
      "PACK_DATA_UNAVAILABLE: " +
        (result.statusMessage || "Missing native result data")
    );
  return result.data as T;
}

// ─── PackWorldAdapter ─────────────────────────────────────────────────────────

/** Typed world operations backed by the polling bridge. */
export class PackWorldAdapter implements World {
  get connectionSignal(): AbortSignal {
    return this.bridge.connectionSignal;
  }
  constructor(private readonly bridge: PackBridge) {}

  // ── Properties ─────────────────────────────────────────────────────────────

  get name(): string {
    return this.bridge.worldName;
  }
  get connectedAt(): Date | null {
    return this.bridge.connectedAt;
  }
  get averagePing(): number | null {
    return null;
  }
  get maxPlayers(): number | null {
    return null;
  }
  get isValid(): boolean {
    return this.bridge.isConnected;
  }

  get localPlayer(): PackPlayerAdapter | null {
    const d = this.bridge.localPlayerData;
    return d ? new PackPlayerAdapter(this.bridge, d) : null;
  }

  get scoreboard(): PackScoreboardAdapter {
    return new PackScoreboardAdapter(this.bridge);
  }

  // ── Methods ────────────────────────────────────────────────────────────────

  /**
   * Time via the scripting API. @minecraft/server's runCommand() returns only
   * successCount (no text), so `time query` output cannot be read
   * from a command in pack mode — we fetch it structurally instead.
   */
  private async getTime(): Promise<{
    absoluteTime: number;
    timeOfDay: number;
    day: number;
  }> {
    const r = await this.bridge.enqueueTask({
      type: "worldOp",
      id: randomUUID(),
      op: "getTime",
    });
    return requireData<{
      absoluteTime: number;
      timeOfDay: number;
      day: number;
    }>(r);
  }

  async runCommand(cmd: string): Promise<CommandResult> {
    // The scripting API does not echo command output. Supply time query
    // results from the world clock to keep
    // shared tools (world.get_time/get_day) transport-agnostic.
    const tq = cmd.trim().match(/^time\s+query\s+(gametime|daytime|day)$/i);
    if (tq) {
      const t = await this.getTime();
      const which = (tq[1] ?? "").toLowerCase();
      const value =
        which === "gametime"
          ? t.absoluteTime
          : which === "daytime"
            ? t.timeOfDay
            : t.day;
      return { statusCode: 0, statusMessage: String(value) };
    }

    const r = await this.bridge.runCommand(cmd);
    return {
      statusCode: r.statusCode,
      statusMessage: r.statusMessage,
      ...(r.data != null ? { data: r.data } : {}),
    };
  }

  async sendMessage(message: string, target?: string): Promise<void> {
    const cmd = target
      ? `tell ${JSON.stringify(target)} ${message}`
      : `say ${message}`;
    requireSuccess(await this.bridge.runCommand(cmd));
  }

  async getPlayers(): Promise<PackPlayerAdapter[]> {
    return this.bridge.playersData.map(
      (p) => new PackPlayerAdapter(this.bridge, p)
    );
  }

  async setTimeOfDay(ticks: number): Promise<void> {
    requireSuccess(await this.bridge.runCommand(`time set ${ticks}`));
  }

  async getDay(): Promise<number> {
    return (await this.getTime()).day;
  }

  async setWeather(
    weatherType: { toString(): string },
    duration?: number
  ): Promise<void> {
    const type = weatherTypeToString(weatherType);
    const cmd =
      duration !== undefined
        ? `weather ${type} ${duration}`
        : `weather ${type}`;
    requireSuccess(await this.bridge.runCommand(cmd));
  }

  async getWeather(): Promise<string> {
    // Bedrock has no "weather query" command; return unknown.
    return "unknown";
  }

  async getTopSolidBlock(location?: {
    x?: number;
    y?: number;
    z?: number;
  }): Promise<{
    blockName: string;
    location: { x: number; y: number; z: number };
  }> {
    const x = location?.x ?? 0;
    const z = location?.z ?? 0;
    const yMax = location?.y ?? 319;

    const task: TaskDimQuery = {
      type: "dimQuery",
      id: randomUUID(),
      query: "getTopSolidBlock",
      x,
      z,
      yMax,
    };
    const r = await this.bridge.enqueueTask(task);
    return requireData<{
      blockName: string;
      location: Vec3;
    }>(r);
  }

  async setBlock(
    location: Vec3,
    blockId: string,
    options?: SetBlockOptions
  ): Promise<void> {
    if (options?.mode && !["replace", "keep", "destroy"].includes(options.mode))
      throw new PackTaskError(
        "Unsupported set block mode",
        "not_started",
        "INVALID_BLOCK_MODE"
      );
    const r = await this.bridge.blockWriteOp({
      op: "set",
      blockId,
      location,
      ...(options?.states ? { blockStates: options.states } : {}),
      ...(options?.mode
        ? { mode: options.mode as NonNullable<TaskBlockWriteOp["mode"]> }
        : {}),
    });
    if (r.statusCode < 0) throw new Error(r.statusMessage);
  }

  async fillBlocks(
    from: Vec3,
    to: Vec3,
    blockId: string,
    options?: FillBlocksOptions
  ): Promise<number> {
    if (options?.replaceBlock !== undefined)
      throw new PackTaskError(
        "Filtered replacement is not supported",
        "not_started",
        "INVALID_BLOCK_OPTIONS"
      );
    if (
      options?.mode &&
      !["replace", "keep", "destroy", "hollow", "outline"].includes(
        options.mode
      )
    )
      throw new PackTaskError(
        "Unsupported fill block mode",
        "not_started",
        "INVALID_BLOCK_MODE"
      );
    const r = await this.bridge.blockWriteOp({
      op: "fill",
      blockId,
      from,
      to,
      ...(options?.states ? { blockStates: options.states } : {}),
      ...(options?.mode
        ? { mode: options.mode as NonNullable<TaskBlockWriteOp["mode"]> }
        : {}),
    });
    if (r.statusCode < 0) throw new Error(r.statusMessage);
    return requireData<{ placed: number }>(r).placed;
  }

  get supportsGuardedWrites(): boolean {
    return this.bridge.supportsGuardedWrites;
  }
  get supportsSmallWriteBatches(): boolean {
    return this.bridge.supportsSmallWriteBatches;
  }
  async writeBlocks(
    operations: BlockWriteOperation[],
    options: BlockWriteBatchOptions = {}
  ): Promise<BlockWriteReceipt[]> {
    if (operations.length === 0) return [];
    const smallWrites = operations.length > BLOCK_WRITE_BATCH_LIMIT;
    if (smallWrites && !this.supportsSmallWriteBatches)
      throw new Error("Block write batch capped at 64 operations");
    if (!validWriteBatch(operations, smallWrites))
      throw new Error("Invalid block write batch size or volume");
    if (options.requireLoaded && !this.supportsGuardedWrites)
      throw new RegionNotLoadedError();
    if (this.bridge.supportsBulkBlockWrites) {
      const result = await this.bridge.enqueueTask({
        type: "blockWriteBatchOp",
        id: randomUUID(),
        operations,
        ...(smallWrites ? { smallWrites: true } : {}),
        stopOnError: options.stopOnError !== false,
        ...(options.requireLoaded ? { requireLoaded: true } : {}),
      });
      if (result.statusCode < 0) throw new Error(result.statusMessage);
      const data = result.data as
        | { receipts?: BlockWriteReceipt[]; notStarted?: string }
        | undefined;
      if (
        options.requireLoaded &&
        data?.notStarted === "REGION_NOT_LOADED" &&
        data.receipts === undefined
      )
        throw new RegionNotLoadedError();
      if (data?.notStarted !== undefined || !Array.isArray(data?.receipts))
        throw new Error("Invalid block write batch response");
      return data.receipts;
    }
    const receipts: BlockWriteReceipt[] = [];
    for (const operation of operations) {
      const { from, to, blockId, states } = operation;
      const single = from.x === to.x && from.y === to.y && from.z === to.z;
      let result: TaskResult;
      try {
        result = await this.bridge.blockWriteOp({
          op: single ? "set" : "fill",
          blockId,
          ...(single ? { location: from } : { from, to }),
          ...(states ? { blockStates: states } : {}),
        });
      } catch (error) {
        // Earlier legacy operations were independently acknowledged. Preserve
        // their receipts while keeping the current operation non-retryable.
        throw new UncertainBlockWriteError(
          error instanceof Error ? error.message : String(error),
          receipts
        );
      }
      const benign = /\b0 blocks? filled/i.test(result.statusMessage);
      const data = result.data as { placed?: number } | undefined;
      const success = result.statusCode >= 0 || benign;
      receipts.push(
        success
          ? {
              success: true,
              ...(benign
                ? { placed: 0 }
                : data?.placed !== undefined
                  ? { placed: data.placed }
                  : single
                    ? { placed: 1 }
                    : {}),
            }
          : { success: false, error: result.statusMessage }
      );
      if (!success && options.stopOnError !== false) break;
    }
    return receipts;
  }

  // ── Rich scripting-API operations (delegate to the bridge) ────────────────

  effectOp(args: Omit<TaskEffectOp, "type" | "id">): Promise<TaskResult> {
    return this.bridge.effectOp(args);
  }

  entityOp(args: Omit<TaskEntityOp, "type" | "id">): Promise<TaskResult> {
    return this.bridge.entityOp(args);
  }

  get supportsMaterialDefaults(): boolean {
    return this.bridge.supportsMaterialDefaults;
  }
  get supportsSparseRegions(): boolean {
    return this.bridge.supportsSparseRegions;
  }
  get supportsUniformRegions(): boolean {
    return this.bridge.supportsUniformRegions;
  }
  get gentleReads(): boolean {
    return this.bridge.gentleReads;
  }
  get supportsGuardedViews(): boolean {
    return this.bridge.supportsGuardedViews;
  }
  get supportsCompactReads(): boolean {
    return this.bridge.supportsCompactReads;
  }

  get mutationEpoch(): number {
    return this.bridge.mutationEpoch;
  }
  get readEpoch(): number {
    return this.bridge.readEpoch;
  }

  get supportsRegionRanges(): boolean {
    return this.bridge.supportsRegionRanges;
  }

  get supportsRegionReads(): boolean {
    return this.bridge.supportsRegionReads;
  }

  blockQueryOp(
    args: Omit<TaskBlockQueryOp, "type" | "id">
  ): Promise<TaskResult> {
    return this.bridge.blockQueryOp(args);
  }

  soundOp(args: Omit<TaskSoundOp, "type" | "id">): Promise<TaskResult> {
    return this.bridge.soundOp(args);
  }

  persistOp(args: Omit<TaskPersistOp, "type" | "id">): Promise<TaskResult> {
    return this.bridge.persistOp(args);
  }

  biomeOp(args: Omit<TaskBiomeOp, "type" | "id">): Promise<TaskResult> {
    return this.bridge.biomeOp(args);
  }
}

// ─── PackPlayerAdapter ────────────────────────────────────────────────────────

export class PackPlayerAdapter implements Player {
  constructor(
    private readonly bridge: PackBridge,
    private readonly data: PackPlayer
  ) {}

  // ── Properties ─────────────────────────────────────────────────────────────

  get name(): string {
    return this.data.name;
  }
  get rawName(): string {
    return this.data.rawName || this.data.name;
  }
  get uniqueId(): string | null {
    return this.data.uniqueId || null;
  }
  get uuid(): string | null {
    return this.data.uuid ?? null;
  }
  get deviceId(): string | null {
    return this.data.deviceId ?? null;
  }
  get xuid(): string | null {
    return this.data.xuid ?? null;
  }
  get isValid(): boolean {
    return this.data.isValid;
  }
  get isLoaded(): boolean {
    return this.data.isLoaded;
  }
  get isLocalPlayer(): boolean {
    return this.data.isLocalPlayer;
  }

  /**
   * On-screen title/subtitle/action-bar display.
   *
   * The native API exposes a live ScreenDisplay object. The bridge has no
   * scripting handle to the
   * player object here, so this returns a command-backed adapter that drives
   * Bedrock's `titleraw` / `title` commands targeted at this player.
   */
  get onScreenDisplay(): PackScreenDisplayAdapter {
    return new PackScreenDisplayAdapter(this.bridge, this.data);
  }

  // ── Methods ────────────────────────────────────────────────────────────────

  async getLocation(): Promise<{ x: number; y: number; z: number }> {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "getLocation",
      playerName: this.data.name,
    });
    return requireData<Vec3>(r);
  }

  async query(): Promise<{
    yRot: number;
    xRot: number;
    dimension?: string;
    location?: { x: number; y: number; z: number };
  }> {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "query",
      playerName: this.data.name,
    });
    return requireData<{
      yRot: number;
      xRot: number;
      dimension?: string;
      location?: Vec3;
    }>(r);
  }

  async sendMessage(message: string): Promise<void> {
    requireSuccess(
      await this.bridge.runCommand(
        `tell ${JSON.stringify(this.data.name)} ${message}`
      )
    );
  }

  async giveItem(itemId: string, amount = 1, _opts?: unknown): Promise<void> {
    requireSuccess(
      await this.bridge.runCommand(
        `give ${JSON.stringify(this.data.name)} ${itemId} ${amount}`
      )
    );
  }

  async setGameMode(gameMode?: { toString(): string }): Promise<void> {
    const mode =
      gameMode !== undefined ? gameModeToString(gameMode) : "survival";
    requireSuccess(
      await this.bridge.runCommand(
        `gamemode ${mode} ${JSON.stringify(this.data.name)}`
      )
    );
  }

  async addLevel(levels: number): Promise<void> {
    requireSuccess(
      await this.bridge.runCommand(
        `xp ${levels}L ${JSON.stringify(this.data.name)}`
      )
    );
  }

  async getAbilities(): Promise<Record<string, boolean>> {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "getAbilities",
      playerName: this.data.name,
    });
    return requireData<Record<string, boolean>>(r);
  }

  async updateAbility(
    ability: { toString(): string },
    value: boolean
  ): Promise<void> {
    requireSuccess(
      await this.bridge.runCommand(
        `ability ${JSON.stringify(this.data.name)} ${String(ability)} ${value}`
      )
    );
  }

  async getTags(): Promise<string[]> {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "getTags",
      playerName: this.data.name,
    });
    return requireData<string[]>(r);
  }

  async hasTag(tag: string): Promise<boolean> {
    const tags = await this.getTags();
    return tags.includes(tag);
  }

  async getPing(): Promise<number | null> {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "getPing",
      playerName: this.data.name,
    });
    requireSuccess(r);
    return typeof r.data === "number" ? r.data : null;
  }

  async teleport(
    x: number,
    y: number,
    z: number,
    yRot?: number,
    xRot?: number
  ): Promise<void> {
    const rot = yRot !== undefined ? ` ${yRot} ${xRot ?? 0}` : "";
    requireSuccess(
      await this.bridge.runCommand(
        `tp ${JSON.stringify(this.data.name)} ${x} ${y} ${z}${rot}`
      )
    );
  }

  async setRotation(yRot: number, xRot = 0): Promise<void> {
    requireSuccess(
      await this.bridge.runCommand(
        `tp ${JSON.stringify(this.data.name)} ~ ~ ~ ${yRot} ${xRot}`
      )
    );
  }

  async getInventory(): Promise<
    Array<{ slot: number; typeId: string; amount: number; nameTag?: string }>
  > {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "getInventory",
      playerName: this.data.name,
    });
    return requireData<
      Array<{ slot: number; typeId: string; amount: number; nameTag?: string }>
    >(r);
  }
}

// ─── PackScreenDisplayAdapter ─────────────────────────────────────────────────

/**
 * Implements ScreenDisplay through Bedrock commands targeted at the owning
 * player:
 *
 *   - title / subtitle / actionbar →
 *       `titleraw <target> title|subtitle|actionbar <rawtext-json>`
 *   - fade/stay/fade-out timing    → `titleraw <target> times <in> <stay> <out>`
 *   - clear / reset                → `title <target> clear|reset`
 *
 * The player is targeted with a `@a[name="<name>"]` selector so names
 * containing spaces work and only the owning player is affected. Arbitrary
 * text is delivered via `titleraw` + JSON `rawtext` so it cannot break out of
 * the command (no formatting-code or quoting pitfalls of plain `title`).
 */
export class PackScreenDisplayAdapter implements ScreenDisplay {
  constructor(
    private readonly bridge: PackBridge,
    private readonly data: PackPlayer
  ) {}

  /**
   * Reflects whether this display can currently be driven: the pack must be
   * connected and the player handle valid (mirrors `PackPlayerAdapter.isValid`
   * combined with the bridge connection used by other adapters' `isValid`).
   */
  get isValid(): boolean {
    return this.bridge.isConnected && this.data.isValid;
  }

  /** `@a[name="<name>"]` selector targeting only the owning player. */
  private get target(): string {
    return `@a[name=${JSON.stringify(this.data.name)}]`;
  }

  /** Build a `{"rawtext":[{"text":"…"}]}` payload that safely carries any text. */
  private rawtext(text: string): string {
    return JSON.stringify({ rawtext: [{ text }] });
  }

  private async titleraw(
    kind: "title" | "subtitle" | "actionbar",
    text: string
  ): Promise<void> {
    requireSuccess(
      await this.bridge.runCommand(
        `titleraw ${this.target} ${kind} ${this.rawtext(text)}`
      )
    );
  }

  /** Bedrock: `titleraw <t> times <fadeIn> <stay> <fadeOut>` (ticks). */
  private async times(
    fadeIn: number,
    stay: number,
    fadeOut: number
  ): Promise<void> {
    requireSuccess(
      await this.bridge.runCommand(
        `titleraw ${this.target} times ${Math.round(fadeIn)} ${Math.round(
          stay
        )} ${Math.round(fadeOut)}`
      )
    );
  }

  /**
   * Show a title (optionally with subtitle + timing). In Bedrock the `times`
   * must be applied before the title is shown for it to take effect, and the
   * subtitle must be queued before the title (the title command is what
   * actually renders both).
   */
  async setTitle(
    title: string,
    options?: { subtitle?: string; times?: TitleTimeOptions }
  ): Promise<void> {
    if (options?.times) {
      await this.times(
        options.times.fadeIn,
        options.times.stay,
        options.times.fadeOut
      );
    }
    if (options?.subtitle !== undefined) {
      await this.titleraw("subtitle", options.subtitle);
    }
    await this.titleraw("title", title);
  }

  async updateSubtitle(subtitle: string): Promise<void> {
    await this.titleraw("subtitle", subtitle);
  }

  async setActionBar(text: string): Promise<void> {
    await this.titleraw("actionbar", text);
  }

  async setTitleDuration(options: TitleTimeOptions): Promise<void> {
    await this.times(options.fadeIn, options.stay, options.fadeOut);
  }

  async clearTitle(): Promise<void> {
    requireSuccess(await this.bridge.runCommand(`title ${this.target} clear`));
  }

  async resetTitle(): Promise<void> {
    requireSuccess(await this.bridge.runCommand(`title ${this.target} reset`));
  }
}

// ─── PackScoreboardAdapter ────────────────────────────────────────────────────

/** A name as one word of a command, in quotes if it needs them. */
const commandWord = (name: string): string =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : JSON.stringify(name);
/** `*` and `@a` stand for several score holders and must stay unquoted. */
const isSelector = (player: string): boolean =>
  player === "*" || player.startsWith("@");
const scoreHolder = (player: string): string =>
  isSelector(player) ? player : commandWord(player);

export class PackScoreboardAdapter implements Scoreboard {
  constructor(private readonly bridge: PackBridge) {}

  private async cmd(scoreCmd: string): Promise<TaskResult> {
    return this.bridge.runCommand(`scoreboard ${scoreCmd}`);
  }

  async getObjectives(): Promise<ScoreboardObjective[]> {
    const r = await this.bridge.scoreboardOp({ op: "getObjectives" });
    const d = requireData<{
      objectives: Array<{ id: string; displayName: string }>;
    }>(r);
    return d.objectives.map((o) => ({ ...o, toJSON: () => o }));
  }

  async addObjective(
    id: string,
    displayName?: string
  ): Promise<ScoreboardObjective | null> {
    const displayArg =
      displayName !== undefined ? ` ${JSON.stringify(displayName)}` : "";
    requireSuccess(
      await this.cmd(`objectives add ${commandWord(id)} dummy${displayArg}`)
    );
    const obj = { id, displayName: displayName ?? id };
    return { ...obj, toJSON: () => obj };
  }

  async removeObjective(id: string): Promise<boolean> {
    requireSuccess(await this.cmd(`objectives remove ${commandWord(id)}`));
    return true;
  }

  async getScore(player: string, objectiveId: string): Promise<number> {
    const r = await this.bridge.scoreboardOp({
      op: "getScore",
      objectiveId,
      player,
    });
    return requireData<{ score: number }>(r).score;
  }

  async setScore(
    player: string,
    objectiveId: string,
    score: number
  ): Promise<number> {
    requireSuccess(
      await this.cmd(
        `players set ${scoreHolder(player)} ${commandWord(objectiveId)} ${score}`
      )
    );
    return score;
  }

  async addScore(
    player: string,
    objectiveId: string,
    score: number
  ): Promise<number | undefined> {
    requireSuccess(
      await this.cmd(
        `players add ${scoreHolder(player)} ${commandWord(objectiveId)} ${score}`
      )
    );
    return this.scoreAfter(player, objectiveId);
  }

  async removeScore(
    player: string,
    objectiveId: string,
    score: number
  ): Promise<number | undefined> {
    requireSuccess(
      await this.cmd(
        `players remove ${scoreHolder(player)} ${commandWord(objectiveId)} ${score}`
      )
    );
    return this.scoreAfter(player, objectiveId);
  }

  /** The score that a change led to. The change stands even if this fails, and
   * a selector has no single score. */
  private async scoreAfter(
    player: string,
    objectiveId: string
  ): Promise<number | undefined> {
    if (isSelector(player)) return undefined;
    try {
      return await this.getScore(player, objectiveId);
    } catch {
      return undefined;
    }
  }

  async resetScore(player: string, objectiveId?: string): Promise<void> {
    const objArg =
      objectiveId !== undefined ? ` ${commandWord(objectiveId)}` : "";
    requireSuccess(
      await this.cmd(`players reset ${scoreHolder(player)}${objArg}`)
    );
  }

  async setDisplay(
    displaySlot: { toString(): string },
    objectiveId?: string,
    sortOrder?: { toString(): string }
  ): Promise<void> {
    const slot = String(displaySlot);
    const objArg =
      objectiveId !== undefined ? ` ${commandWord(objectiveId)}` : "";
    const sortArg = sortOrder !== undefined ? ` ${String(sortOrder)}` : "";
    requireSuccess(
      await this.cmd(`objectives setdisplay ${slot}${objArg}${sortArg}`)
    );
  }

  async getScores(
    player: string
  ): Promise<Array<{ objective: string; score: number }>> {
    const r = await this.bridge.scoreboardOp({ op: "getScores", player });
    return requireData<{ scores: Array<{ objective: string; score: number }> }>(
      r
    ).scores;
  }
}

function weatherTypeToString(wt: { toString(): string }): string {
  const s = String(wt).toLowerCase();
  if (s.includes("rain")) return "rain";
  if (s.includes("thunder")) return "thunder";
  return "clear";
}

function gameModeToString(gm: { toString(): string }): string {
  const s = String(gm).toLowerCase();
  if (s.includes("creative")) return "creative";
  if (s.includes("adventure")) return "adventure";
  if (s.includes("spectator")) return "spectator";
  return "survival";
}
