/**
 * A simulated world in which the bridge itself plays characters, for embodied-service.ts. Each
 * character has a play: what it sees at its n-th view, what becomes of its n-th action, and what the
 * pack does with a task. All of that goes by such numbers and not by the clock, so that two bridges
 * can be compared. Only how long an action lasts goes by the clock.
 */
import type { AgentInput, AgentTask } from "../../../src/agent/protocol.js";
import type { FakeAgent, Planned } from "./agent-world.js";
import { HOME, PlayerWorld, type Scene } from "./player-world.js";
import type { JsonObject, Reply } from "./two-bridges.js";

/** What a character sees and has. Whatever is left out is quiet. */
export interface View {
  health?: number;
  scene?: Scene;
}

export interface Play {
  /** What the n-th view shows, from 1. Looks and the ends of actions count alike. */
  view?: (n: number, stage: Stage) => View;
  /** How the n-th action goes, from 1. */
  act?: (n: number, input: AgentInput) => Planned | undefined;
  /** What the pack answers to the n-th task of a kind instead of its usual reply. */
  reply?: (
    kind: keyof Stage["counts"],
    n: number,
    task: AgentTask
  ) => Reply | undefined;
}

export class Stage {
  views = 0;
  readonly counts = { look: 0, act: 0, claim: 0, other: 0 };
  constructor(readonly play: Play) {}
  get looks(): number {
    return this.counts.look;
  }
  get acts(): number {
    return this.counts.act;
  }
  get claims(): number {
    return this.counts.claim;
  }
  /** Counts a task, and says what the pack answers to it. */
  next(kind: keyof Stage["counts"], task: AgentTask): Reply | undefined {
    const n = ++this.counts[kind];
    return this.play.reply?.(kind, n, task);
  }
}

const at = (dx: number, dy: number, dz: number) => ({
  x: Math.floor(HOME.x) + dx,
  y: HOME.y + dy,
  z: Math.floor(HOME.z) + dz,
});
/** A level floor all around. */
export const FLOOR: JsonObject[] = Array.from({ length: 49 }, (_, i) => {
  const [dx, dz] = [(i % 7) - 3, Math.floor(i / 7) - 3];
  return {
    position: at(dx, -1, dz),
    block: "minecraft:grass_block",
    states: {},
    face: "Up",
    distance: Math.hypot(dx, dz, 1.6),
    support: { height: 1, solid: true },
  };
});

/** A block straight ahead of a character that looks south. */
export const block = (
  name: string,
  dz: number,
  more: JsonObject = {}
): JsonObject => ({
  position: at(0, 1, dz),
  block: `minecraft:${name}`,
  states: {},
  face: "North",
  distance: dz,
  ...more,
});
/** A creature in sight. */
export const body = (
  type: string,
  distance: number,
  bearing = 0,
  name?: string
): JsonObject => ({
  entity_id: `-7770${type.length}`,
  type,
  ...(name === undefined ? {} : { name }),
  position: { ...HOME, z: HOME.z + distance },
  distance,
  bearing,
  pitch: 0,
});

export function quiet(more: Scene = {}): Scene {
  return {
    camera: {
      eye: { x: HOME.x, y: HOME.y + 1.62, z: HOME.z },
      yaw: 0,
      pitch: 10.123456789,
      fov: 80,
      maxDistance: 16,
    },
    blocks: FLOOR,
    visible: [],
    inventory: { selected_slot: 0, slots: [] },
    hunger: 20,
    on_ground: true,
    ...more,
  };
}

export class EmbodiedWorld extends PlayerWorld {
  readonly stages = new Map<string, Stage>();

  /** Gives a character a play, whether or not it exists yet. */
  begins(name: string, play: Play): Stage {
    const stage = new Stage(play);
    this.stages.set(name, stage);
    return stage;
  }

  constructor(generation: string) {
    super(generation);
    // Runs have limits of time, and stops and lost connections come while an action lasts.
    this.pace = "clock";
    this.begin((task) => {
      if (task.type !== "agentOp" || task.op === "release") return undefined;
      const m = this.agents.get(task.identity);
      const stage = this.stages.get(m?.name ?? task.identity);
      if (!stage) return undefined;
      const own = !!task.access?.playerId;
      const polls = task.input.action === "status";
      const kind =
        own && task.op === "observe"
          ? "look"
          : own && task.op === "command" && !polls
            ? "act"
            : task.op === "delegate"
              ? "claim"
              : "other";
      if (kind === "other" && polls) return undefined;
      return stage.next(kind, task);
    });
  }

  protected override planned(m: FakeAgent, input: AgentInput): Planned {
    const stage = this.stages.get(m.name);
    const own = stage?.play.act?.(stage.acts, input);
    if (own) return own;
    // A quiet wait would only take time.
    if (stage && input.action === "wait") {
      const { evidence } = super.planned(m, input);
      return { ms: 40, ...(evidence ? { evidence } : {}) };
    }
    return super.planned(m, input);
  }

  protected override observation(m: FakeAgent, task: AgentTask): unknown {
    const stage = this.stages.get(m.name);
    if (!stage || !task.access?.playerId)
      return {
        ...(super.observation(m, task) as JsonObject),
        // What a goal needs besides.
        captured_at: Date.now(),
        movement: { forward: true, backward: true, left: true, right: true },
      };
    const view = stage.play.view?.(++stage.views, stage) ?? {};
    this.scenes.set(m.identity, view.scene ?? quiet());
    const seen = super.observation(m, task) as JsonObject;
    return {
      ...seen,
      self: {
        ...(seen["self"] as JsonObject),
        ...(view.health === undefined ? {} : { health: view.health }),
      },
    };
  }
}
