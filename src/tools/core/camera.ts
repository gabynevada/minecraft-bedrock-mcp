import { z } from "zod";
import { agentContext, type AgentContext } from "../../agent/context.js";
import { BaseTool } from "../base/tool.js";
import type { InputSchema, ToolCallResult } from "../../types.js";
import {
  cancelledResult,
  throwIfAborted,
} from "../../utils/sequence-runner.js";

const coordinate = z.number().min(-30_000_000).max(30_000_000);
const position = {
  x: coordinate,
  y: z.number().min(-64).max(320),
  z: coordinate,
};
const aim = {
  look_at_x: coordinate.optional(),
  look_at_y: position.y.optional(),
  look_at_z: coordinate.optional(),
  entity: z
    .string()
    .min(1)
    .max(512)
    // Reject command separators and NUL before constructing a command.
    // oxlint-disable-next-line no-control-regex
    .regex(/^[^\r\n\u0000]+$/)
    .optional(),
  pitch: z.number().min(-90).max(90).optional(),
  yaw: z.number().min(-180).max(180).optional(),
};
const animation = {
  duration: z.number().min(0.1).max(60).optional(),
  easing: z.enum(["linear", "smooth", "bounce", "elastic"]).optional(),
};
const fade = {
  fade_in: z.number().min(0).max(60).optional(),
  fade_hold: z.number().min(0).max(60).optional(),
  fade_out: z.number().min(0).max(60).optional(),
  color: z.enum(["black", "white", "red", "green", "blue"]).optional(),
};
const mode = z.enum([
  "first_person",
  "third_person",
  "front_view",
  "enable_movement",
  "disable_movement",
  "enable_camera_control",
  "disable_camera_control",
]);
const exactName = z
  .string()
  .min(1)
  .max(64)
  // oxlint-disable-next-line no-control-regex
  .regex(/^[^@\r\n\u0000][^\r\n\u0000]*$/);
const targeting = {
  player_name: exactName.optional(),
  players: z.array(exactName).min(1).max(100).optional(),
  all_players: z.literal(true).optional(),
};

/** Expand optional aim groups so discovery rejects partial/ambiguous directions. */
function withAim<T extends z.ZodObject>(schema: T) {
  const shape: T["shape"] = schema.shape;
  return [
    z.strictObject({ ...shape }),
    z.strictObject({
      ...shape,
      look_at_x: coordinate,
      look_at_y: position.y,
      look_at_z: coordinate,
    }),
    z.strictObject({ ...shape, entity: aim.entity.unwrap() }),
    z.strictObject({
      ...shape,
      pitch: aim.pitch.unwrap(),
      yaw: aim.yaw.unwrap(),
    }),
  ] as const;
}
function withOptionalPosition<T extends z.ZodObject>(schema: T) {
  const shape: T["shape"] = schema.shape;
  return [
    z.strictObject({ ...shape }),
    z.strictObject({ ...shape, ...position }),
  ] as const;
}
const shotSchema = z
  .union([
    ...withAim(z.strictObject({ type: z.literal("move_to"), ...position })),
    ...withAim(
      z.strictObject({
        type: z.literal("smooth_move"),
        ...position,
        ...animation,
      })
    ),
    ...withOptionalPosition(
      z.strictObject({
        type: z.literal("track_entity"),
        entity: aim.entity.unwrap(),
        ...animation,
      })
    ),
    z.strictObject({ type: z.literal("fade"), ...fade }),
    z.strictObject({
      type: z.literal("wait"),
      wait_time: z.number().min(0).max(60).optional(),
    }),
    z.strictObject({ type: z.literal("reset") }),
    z.strictObject({ type: z.literal("set_mode"), mode }),
  ])
  .meta({ id: "cameraShot" });
const cameraActions = [
  ...withAim(z.strictObject({ action: z.literal("move_to"), ...position })),
  ...withAim(
    z.strictObject({
      action: z.literal("smooth_move"),
      ...position,
      ...animation,
      auto_clear: z.boolean().optional(),
    })
  ),
  ...withOptionalPosition(
    z.strictObject({
      action: z.literal("track_entity"),
      entity: aim.entity.unwrap(),
      ...animation,
      auto_clear: z.boolean().optional(),
    })
  ),
  z.strictObject({ action: z.literal("fade"), ...fade }),
  z.strictObject({ action: z.literal("reset") }),
  z.strictObject({ action: z.literal("set_mode"), mode }),
  z.strictObject({
    action: z.literal("sequence"),
    shots: z.array(shotSchema).min(1).max(100),
    auto_clear: z.boolean().optional(),
  }),
] as const;
/** Concrete strict variants avoid intersection-of-unions JSON Schema ambiguity. */
function withTargets<T extends z.ZodObject>(
  schema: T
): z.ZodType<Record<string, unknown>> {
  const shape: T["shape"] = schema.shape;
  return z.union([
    z.strictObject({ ...shape, player_name: exactName }),
    z.strictObject({ ...shape, players: targeting.players.unwrap() }),
    z.strictObject({ ...shape, all_players: z.literal(true) }),
  ]);
}
const cameraSchema = z.union(cameraActions.map(withTargets));
type CameraShot = z.infer<typeof shotSchema>;
// Execution reads only dispatch/target fields here; each shot is already fully
// validated by the concrete native branches above.
interface CameraArgs extends Record<string, unknown> {
  action: string;
  player_name?: string;
  players?: string[];
  all_players?: true;
  auto_clear?: boolean;
  duration?: number;
  shots?: CameraShot[];
}
interface Ownership {
  targets: string[];
  signal: AbortSignal | undefined;
  context: AgentContext | undefined;
  timer?: ReturnType<typeof setTimeout>;
  abort?: () => void;
  cleanup?: Promise<ToolCallResult[]>;
}

/** Each player has one active camera owner; later calls invalidate earlier timers. */
export class CameraTool extends BaseTool {
  readonly name = "camera";
  readonly description =
    "Control human players' in-game cameras. Select exact player_name, players, or deliberately all_players:true (snapshots currently online players). Actions: move_to, smooth_move, track_entity, fade, reset, set_mode, sequence. Use scan for agent images. New calls supersede earlier camera timers only for their targets. Cancellation clears only still-owned cameras. reset clears the view; input permissions are changed only by set_mode. Animated actions and sequences auto-clear by default; move_to/set_mode persist until reset.";
  override readonly nativeInputSchema = cameraSchema;
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Camera action",
        enum: [
          "move_to",
          "smooth_move",
          "track_entity",
          "fade",
          "reset",
          "set_mode",
          "sequence",
        ],
      },
      player_name: { type: "string", description: "Exact online player name" },
      players: {
        type: "array",
        description: "Exact online player names",
        items: { type: "string", description: "Player name" },
      },
      all_players: {
        type: "boolean",
        description: "Explicitly target a snapshot of every online player",
      },
    },
    required: ["action"],
  };
  private readonly owners = new Map<string, Ownership>();
  private readonly operations = new Set<Ownership>();

  /** Stop deferred work when the server closes. Does not mutate the world. */
  override dispose(): void {
    for (const owner of this.operations) this.release(owner);
  }

  private release(owner: Ownership): void {
    if (owner.timer) clearTimeout(owner.timer);
    if (owner.abort) owner.signal?.removeEventListener("abort", owner.abort);
    for (const target of owner.targets)
      if (this.owners.get(target) === owner) this.owners.delete(target);
    this.operations.delete(owner);
  }

  private reserve(targets: string[], signal?: AbortSignal): Ownership {
    const owner: Ownership = {
      targets,
      signal,
      context: agentContext.getStore(),
    };
    const previous = new Set(targets.map((name) => this.owners.get(name)));
    for (const target of targets) this.owners.set(target, owner);
    for (const old of previous)
      if (old && !old.targets.some((name) => this.owners.get(name) === old))
        this.release(old);
    this.operations.add(owner);
    owner.abort = () => {
      owner.cleanup ??= this.clearOwned(owner);
    };
    signal?.addEventListener("abort", owner.abort, { once: true });
    if (signal?.aborted) owner.abort();
    return owner;
  }

  /** Cleanup intentionally outlives the cancelled request, but never a newer owner. */
  private async clearOwned(owner: Ownership): Promise<ToolCallResult[]> {
    if (owner.timer) clearTimeout(owner.timer);
    const clear = async () => {
      const results: ToolCallResult[] = [];
      for (const target of owner.targets) {
        if (this.owners.get(target) !== owner) continue;
        this.owners.delete(target);
        results.push(
          await this.executeCommand(`camera ${JSON.stringify(target)} clear`)
        );
      }
      this.release(owner);
      return results;
    };
    return owner.context
      ? agentContext.run({ ...owner.context, signal: undefined }, clear)
      : clear();
  }

  async execute(input: unknown): Promise<ToolCallResult> {
    const parsed = cameraSchema.safeParse(input);
    if (!parsed.success)
      return this.createErrorResponse(
        `Invalid camera input: ${parsed.error.message}`
      );
    return this.executeParsed(parsed.data as CameraArgs);
  }

  protected override async executeParsed(
    args: CameraArgs
  ): Promise<ToolCallResult> {
    const signal = agentContext.getStore()?.signal;
    if (signal?.aborted)
      return cancelledResult("Camera cancelled before execution");
    let owner: Ownership | undefined;
    try {
      if (!this.world)
        return this.createErrorResponse("Minecraft world not connected");
      const online = (await this.world.getPlayers()).map(
        (player) => player.name
      );
      const targets = [
        ...new Set(
          args.all_players ? online : (args.players ?? [args.player_name!])
        ),
      ];
      if (!targets.length)
        return this.createErrorResponse("No players online for camera action");
      const missing = targets.filter((name) => !online.includes(name));
      if (missing.length)
        return this.createErrorResponse(
          `Players not online: ${missing.join(", ")}`
        );
      throwIfAborted(signal);
      owner = this.reserve(targets, signal);
      let result: ToolCallResult;
      if (args.action === "sequence") {
        const results: ToolCallResult[] = [];
        for (const shot of args.shots!) {
          throwIfAborted(signal);
          const shotResult = await this.runShot(shot, owner);
          results.push(shotResult);
          if (!shotResult.success) break;
          if (shot.type !== "wait") await this.delay(this.duration(shot));
        }
        result = {
          ...results.find((shot) => !shot.success),
          success: results.every((shot) => shot.success),
          data: { results, skipped: args.shots!.length - results.length },
          message: `Camera sequence: ${results.length}/${args.shots!.length} shots executed`,
        };
        if (args.auto_clear !== false) {
          const cleanup = await this.clearOwned(owner);
          if (cleanup.some((clear) => !clear.success))
            result = {
              ...result,
              success: false,
              ...(cleanup.some((c) => c.outcome === "unknown")
                ? { outcome: "unknown" as const }
                : {}),
              retryable: false,
              message: "Camera sequence cleanup failed",
              data: { ...(result.data as Record<string, unknown>), cleanup },
            };
        }
      } else {
        result = await this.runShot(
          { ...args, type: args.action } as CameraShot,
          owner
        );
      }
      if (result.outcome !== "unknown") throwIfAborted(signal);
      if (owner.cleanup) {
        // Releasing now would keep the cleanup from the targets it has not
        // reached yet.
        await owner.cleanup;
      } else if (
        result.success &&
        (args.action === "smooth_move" || args.action === "track_entity") &&
        args.auto_clear !== false
      ) {
        const scheduled = owner;
        // The end of this request aborts its signal. That must not cut the
        // animation short, so from here on only the timer or a newer call acts.
        if (owner.abort) signal?.removeEventListener("abort", owner.abort);
        owner.timer = setTimeout(
          () => {
            scheduled.cleanup ??= this.clearOwned(scheduled);
          },
          ((args.duration ?? 3) + 0.5) * 1000
        );
        owner.timer.unref?.();
      } else this.release(owner);
      return {
        ...result,
        ...(!result.success ? { retryable: false } : {}),
        data: {
          ...(result.data as Record<string, unknown> | undefined),
          targets,
        },
      };
    } catch (error) {
      let cleanup: ToolCallResult[] = [];
      if (owner) {
        owner.cleanup ??= this.clearOwned(owner);
        cleanup = await owner.cleanup;
      }
      return signal?.aborted
        ? {
            ...cancelledResult(
              "Camera cancelled; cleanup attempted for still-owned targets"
            ),
            data: { targets: owner?.targets ?? [], cleanup },
          }
        : this.createErrorResponse(
            `Camera error: ${error instanceof Error ? error.message : String(error)}`,
            error
          );
    }
  }

  private async runShot(
    shot: CameraShot,
    owner: Ownership
  ): Promise<ToolCallResult> {
    throwIfAborted(owner.signal);
    if (!owner.targets.some((name) => this.owners.get(name) === owner))
      return cancelledResult("Camera action superseded by a newer call");
    if (shot.type === "wait") {
      await this.delay(shot.wait_time ?? 1);
      return this.createSuccessResponse(`Waited ${shot.wait_time ?? 1}s`);
    }
    const results: ToolCallResult[] = [];
    for (const target of owner.targets) {
      throwIfAborted(owner.signal);
      if (this.owners.get(target) !== owner) continue;
      const result = await this.executeCommand(
        this.command(shot, JSON.stringify(target))
      );
      results.push(result);
      if (!result.success) break;
    }
    return {
      ...results.find((result) => !result.success),
      success: results.every((result) => result.success),
      message:
        results.find((result) => !result.success)?.message ??
        `Camera ${shot.type}`,
      data: { results },
    };
  }

  private command(
    shot: Exclude<CameraShot, { type: "wait" }>,
    target: string
  ): string {
    const prefix = `camera ${target}`;
    if (shot.type === "reset") return `${prefix} clear`;
    if (shot.type === "set_mode") {
      const presets: Record<string, string> = {
        first_person: "first_person",
        third_person: "third_person",
        front_view: "third_person_front",
      };
      if (presets[shot.mode])
        return `${prefix} set minecraft:${presets[shot.mode]}`;
      return `inputpermission set ${target} ${shot.mode.endsWith("movement") ? "movement" : "camera"} ${shot.mode.startsWith("enable") ? "enabled" : "disabled"}`;
    }
    if (shot.type === "fade") {
      const colors = {
        black: "0 0 0",
        white: "255 255 255",
        red: "255 0 0",
        green: "0 255 0",
        blue: "0 0 255",
      };
      return `${prefix} fade time ${shot.fade_in ?? 1} ${shot.fade_hold ?? 1} ${shot.fade_out ?? 1} color ${colors[shot.color ?? "black"]}`;
    }
    let command = `${prefix} set minecraft:free`;
    if (shot.type !== "move_to") {
      const easing = {
        linear: "linear",
        smooth: "in_out_cubic",
        bounce: "out_bounce",
        elastic: "out_elastic",
      };
      command += ` ease ${shot.duration ?? 3} ${easing[shot.easing ?? "smooth"]}`;
    }
    if ("x" in shot && shot.x !== undefined)
      command += ` pos ${shot.x} ${shot.y} ${shot.z}`;
    if ("entity" in shot && shot.entity) command += ` facing ${shot.entity}`;
    else if ("look_at_x" in shot && shot.look_at_x !== undefined)
      command += ` facing ${shot.look_at_x} ${shot.look_at_y} ${shot.look_at_z}`;
    else if ("pitch" in shot && shot.pitch !== undefined)
      command += ` rot ${shot.pitch} ${shot.yaw}`;
    return command;
  }

  private duration(shot: CameraShot): number {
    if (shot.type === "smooth_move" || shot.type === "track_entity")
      return shot.duration ?? 3;
    if (shot.type === "fade")
      return (shot.fade_in ?? 1) + (shot.fade_hold ?? 1) + (shot.fade_out ?? 1);
    return 0;
  }
}
