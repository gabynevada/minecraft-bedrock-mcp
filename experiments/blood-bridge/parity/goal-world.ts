/**
 * A simulated world for goals, for goals.ts. A play says what a player sees and what becomes of its
 * actions. Everything goes by the number of looks, actions and orders so far, not by the clock, so
 * that a bridge which does the same sees the same.
 */
import type {
  AgentAction,
  AgentInput,
  AgentObservation,
  AgentTask,
  CombatEvidence,
  HuntConfig,
  IncomingThreat,
  ObservedItem,
  Point,
  ProtectionConfig,
} from "../../../src/agent/protocol.js";
import type { Task, TaskResult } from "../../../src/transport/pack-bridge.js";
import { AgentWorld, type FakeAgent, type Planned } from "./agent-world.js";
import type { JsonObject, Reply } from "./two-bridges.js";

export type Seen = AgentObservation["visible"][number];
type Ward = Omit<
  NonNullable<AgentObservation["protection"]>,
  "registration" | "events"
>;
type Hunted = Omit<
  NonNullable<AgentObservation["hunt"]>,
  "registration" | "events"
>;

/** Evidence that counts for as long as any script runs, and evidence that never does. */
export const FOREVER = 4_102_444_800_000;
export const LONG_AGO = 1000;

/** One player's surroundings. A play changes them. */
export interface Stage {
  me: string;
  tick: number;
  position: Point;
  health: number | undefined;
  hunger: number | undefined;
  onGround: boolean | undefined;
  yaw: number;
  pitch: number;
  visible: Seen[];
  slots: ObservedItem[];
  selected: number;
  shield: boolean;
  effects: NonNullable<AgentObservation["effects"]> | undefined;
  blocks: AgentObservation["blocks"];
  steps: AgentObservation["movement"];
  navigation: JsonObject | undefined;
  ward: Ward;
  hunted: Hunted;
  /** Hits, for whichever order the player has. */
  events: CombatEvidence[];
  /** The order that the player has now, and how many it got. */
  order: ProtectionConfig | HuntConfig | undefined;
  op: "protect" | "hunt" | undefined;
  orders: number;
  looks: number;
  acts: number;
  /** Whether news follows on every look, so that nobody waits a whole second. */
  lively: boolean;
}

/** What happens to one player. Every part may answer the task itself. */
export interface Play {
  setup?(s: Stage, m: FakeAgent): void;
  /** Before the look with this number, from 1. */
  look?(s: Stage, n: number, task: AgentTask, m: FakeAgent): Reply | void;
  /** When the action with this number begins. */
  act?(s: Stage, input: AgentInput, n: number, m: FakeAgent): Planned | void;
  /** Before the order with this number. `null` ends one and does not count. */
  order?(
    s: Stage,
    config: ProtectionConfig | HuntConfig | null,
    n: number
  ): Reply | void;
  /** Before every other task. */
  task?(s: Stage, task: AgentTask, m: FakeAgent): Reply | void;
}

export const point = (x: number, y: number, z: number): Point => ({ x, y, z });

export const seen = (
  entity_id: string,
  type: string,
  position: Point,
  more: Partial<Seen> = {}
): Seen => ({ entity_id, type, position, distance: 0, bearing: 0, ...more });

export const item = (
  slot: number,
  type: string,
  capability?: ObservedItem["capability"],
  more: Partial<ObservedItem> = {}
): ObservedItem => ({
  slot,
  type: `minecraft:${type}`,
  count: 1,
  fingerprint: `${type}-${slot}`,
  ...(capability ? { capability } : {}),
  ...more,
});

export const hit = (
  event_id: string,
  s: Stage,
  victim_id: string,
  attacker_id: string | undefined,
  more: Partial<CombatEvidence> = {}
): CombatEvidence => ({
  event_id,
  tick: s.tick,
  expires_at: FOREVER,
  victim_id,
  ...(attacker_id === undefined ? {} : { attacker_id }),
  cause: "entityAttack",
  damage: 3,
  ...more,
});

export const threat = (
  source_id: string,
  s: Stage,
  more: Partial<IncomingThreat> = {}
): IncomingThreat => ({
  source_id,
  kind: "melee_approach",
  threatened_actor: "guardian",
  threatened_entity_id: s.me,
  urgency: "high",
  observed_tick: s.tick,
  expires_tick: s.tick + 20,
  prediction: "estimated",
  time_to_contact_ms: 300,
  evidence: ["facing", "closing"],
  ...more,
});

/** The name that the pack shows for a player with an order about it. */
const nameOf = (s: Stage, { entity_id }: Seen): string | undefined =>
  s.op === "protect" && entity_id === s.ward.player_entity_id
    ? s.ward.player_name
    : s.hunted.quarry.find((q) => q.entity_id === entity_id)?.name;

const newStage = (me: string): Stage => ({
  me,
  tick: 1000,
  position: point(0.5, 64, 0.5),
  health: 20,
  hunger: 20,
  onGround: true,
  yaw: 0,
  pitch: 0,
  visible: [],
  slots: [],
  selected: 0,
  shield: false,
  effects: undefined,
  blocks: [],
  steps: { forward: true, backward: true, left: true, right: true },
  navigation: undefined,
  ward: {
    player_entity_id: "ward",
    player_name: "Gaby",
    observed_damage: 0,
    observed_self_damage: 0,
    incomplete: false,
  },
  hunted: {
    quarry: [],
    kills: [],
    observed_self_damage: 0,
    observed_quarry_damage: 0,
    hunting_from: 0,
    incomplete: false,
  },
  events: [],
  order: undefined,
  op: undefined,
  orders: 0,
  looks: 0,
  acts: 0,
  lively: true,
});

export class GoalWorld extends AgentWorld {
  /** Plays by the player's name, and the stage of each player by its ID. */
  private readonly plays = new Map<string, Play>();
  readonly stages = new Map<string, Stage>();

  /** Sets the stage for a player that is already there. */
  begins(name: string, play: Play): Stage {
    const m = [...this.agents.values()].find((a) => a.name === name)!;
    const stage = newStage(`-${m.identity.length}`);
    this.plays.set(m.identity, play);
    this.stages.set(m.identity, stage);
    play.setup?.(stage, m);
    return stage;
  }

  /** Tells the bridge that something happened to a player. */
  tell(agent: string, kind: "damage" | "threat" | "navigation"): void {
    const m = this.agents.get(agent);
    if (m) this.notify(m, kind);
  }

  override perform(task: Task): TaskResult & Reply {
    if (task.type !== "agentOp" || task.op === "lease")
      return super.perform(task);
    const id =
      task.input.agent_id ??
      [...this.agents.values()].find((a) => a.name === task.input.agent)
        ?.identity;
    const stage = this.stages.get(id ?? "");
    const m = this.agents.get(id ?? "");
    if (!stage || !m) return super.perform(task);
    const reply = this.hook(stage, this.plays.get(id!)!, task, m);
    if (!reply) return super.perform(task);
    // A reply without a result of its own only delays or loses the usual one.
    return reply.statusCode === undefined && !("data" in reply)
      ? { ...super.perform(task), ...reply }
      : { id: task.id, statusCode: 0, statusMessage: "", ...reply };
  }

  private hook(
    s: Stage,
    play: Play,
    task: AgentTask,
    m: FakeAgent
  ): Reply | void {
    if (task.op === "observe") {
      s.looks++;
      s.tick += 2;
      const reply = play.look?.(s, s.looks, task, m);
      // Late news about an earlier look would cause one more. An action's own report comes sooner.
      const n = s.looks;
      if (s.lively)
        setTimeout(() => {
          if (s.looks === n) this.notify(m, "navigation");
        }, 50);
      return reply;
    }
    if (task.op === "protect" || task.op === "hunt") {
      const config = (task.op === "protect" ? task.protection : task.hunt)!;
      if (config) s.orders++;
      return play.order?.(s, config, s.orders);
    }
    return play.task?.(s, task, m);
  }

  protected override planned(m: FakeAgent, input: AgentInput): Planned {
    const stage = this.stages.get(m.identity);
    if (!stage) return super.planned(m, input);
    stage.acts++;
    const usual = this.usual(stage, input);
    const own = this.plays.get(m.identity)!.act?.(stage, input, stage.acts, m);
    if (input.action === "respawn" && !own?.reason) m.lifecycle = "alive";
    return own
      ? { ...own, evidence: { ...usual.evidence, ...own.evidence } }
      : usual;
  }

  /** What an action does unless the play says otherwise: it works at once. */
  private usual(s: Stage, input: AgentInput): Planned {
    const { action, behavior } = input;
    if (action === "move") s.position.z += input.forward ?? 0;
    if (action === "turn" && input.yaw !== undefined) {
      s.yaw = input.yaw;
      s.pitch = input.pitch ?? s.pitch;
    }
    if (action === "stop" && s.navigation) s.navigation["state"] = "idle";
    if (action !== "behavior" || !behavior) return { ms: 0 };
    switch (behavior.kind) {
      case "escort":
        if (behavior.continuous)
          s.navigation = {
            state: "walking",
            registration: behavior.registration,
            expires_tick: s.tick + 80,
            replans: 0,
            failed_plans: 0,
            stalled_ticks: 0,
            useful_distance: 1.5,
            recovery_attempts: 0,
            teleports: 0,
          };
        return { ms: 0, evidence: { outcome: "escort_intent_accepted" } };
      case "engage":
        return {
          ms: 0,
          evidence: {
            strikes: 2,
            distance_moved: 1.25,
            observed_target_damage: 6,
            started_tick: s.tick,
            completed_tick: s.tick + 5,
            outcome: "target_hit",
          },
        };
      case "recover":
        return { ms: 0, evidence: { outcome: "consumed" } };
      case "escape":
        return { ms: 0, evidence: { escape_completed: true } };
      case "brace":
        return { ms: 0, evidence: { shield_hold_ticks: 12 } };
      case "guard":
        return { ms: 0, evidence: { outcome: "threat_watch_complete" } };
      case "resupply":
        return { ms: 0, evidence: { taken: ["minecraft:iron_sword"] } };
      default:
        return { ms: 0, evidence: { distance_moved: 2.5 } };
    }
  }

  protected override assigned(m: FakeAgent, task: AgentTask): unknown {
    const s = this.stages.get(m.identity);
    if (!s) return super.assigned(m, task);
    const op = task.op as "protect" | "hunt";
    const config = op === "protect" ? task.protection : task.hunt;
    s.order = config ?? undefined;
    s.op = config ? op : undefined;
    s.navigation = undefined;
    if (!config) return {};
    if (op === "hunt") s.hunted.hunting_from = task.hunt!.hunting_from;
    return this.assignment(s);
  }

  private assignment(s: Stage): unknown {
    const { registration } = s.order!;
    const about = s.op === "protect" ? s.ward : s.hunted;
    return structuredClone({ registration, ...about, events: s.events });
  }

  protected override snapshot(m: FakeAgent, action?: AgentAction): JsonObject {
    const plain = super.snapshot(m, action);
    const s = this.stages.get(m.identity);
    if (!s || m.lifecycle === "absent") return plain;
    const { health: _health, ...rest } = plain;
    return structuredClone({
      ...rest,
      position: { ...s.position },
      ...(s.health === undefined ? {} : { health: s.health }),
      ...(s.navigation ? { navigation: s.navigation } : {}),
    }) as JsonObject;
  }

  protected override observation(m: FakeAgent, task: AgentTask): unknown {
    const s = this.stages.get(m.identity);
    if (!s) return super.observation(m, task);
    const eye = { ...s.position, y: s.position.y + 1.62 };
    const far = (p: Point) =>
      Math.sqrt((p.x - eye.x) ** 2 + (p.y - eye.y) ** 2 + (p.z - eye.z) ** 2);
    const profile = task.observation_profile;
    const escort = profile === "escort";
    return structuredClone({
      generation: this.generation,
      tick: s.tick,
      captured_at: Date.now(),
      self: this.snapshot(m),
      camera: { eye, yaw: s.yaw, pitch: s.pitch, fov: 80, maxDistance: 16 },
      blocks: escort ? [] : s.blocks,
      visible: escort
        ? []
        : s.visible.map((e) => ({
            ...e,
            ...(e.name || !nameOf(s, e) ? {} : { name: nameOf(s, e) }),
            distance: e.distance || Math.round(far(e.position) * 100) / 100,
          })),
      inventory: {
        selected_slot: s.selected,
        slots: escort ? [] : s.slots,
        ...(escort ? {} : { shield_equipped: s.shield }),
      },
      ...(s.op === "protect" ? { protection: this.assignment(s) } : {}),
      ...(s.op === "hunt" ? { hunt: this.assignment(s) } : {}),
      ...(s.hunger === undefined ? {} : { hunger: s.hunger }),
      ...(s.onGround === undefined ? {} : { on_ground: s.onGround }),
      ...(s.effects ? { effects: s.effects } : {}),
      movement: escort ? { forward: false, backward: false } : s.steps,
      sampling: {
        rays: escort ? 0 : 45,
        entity_limit: 32,
        complete: false,
        ...(profile ? { profile } : {}),
        ...(escort
          ? { omitted: ["blocks", "visible", "inventory", "movement"] }
          : {}),
      },
    });
  }
}
