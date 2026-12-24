/**
 * A simulated world for the holders of player tokens, for player-mode.ts. It adds to agent-world.ts
 * what only a player gets from the pack: events in an inbox, waits that they end, and views in the
 * receipts of its actions. Everything that a player must never learn has a value that no other thing
 * here has, so that a leak shows in any answer. See SECRETS.
 */
import type {
  AgentAction,
  AgentInput,
  AgentTask,
  PlayerEvent,
} from "../../../src/agent/protocol.js";
import type { Task, TaskResult } from "../../../src/transport/pack-bridge.js";
import { AgentWorld, type FakeAgent, type Planned } from "./agent-world.js";
import type { Json, JsonObject } from "./two-bridges.js";

/** Where the players are. No other number here looks like these. */
export const HOME = { x: 81235.5, y: 71, z: -94562.5 };

/** What no answer to a player may hold, in keys and in values. */
export const SECRETS: Array<[string, RegExp]> = [
  ["a coordinate", /8123\d|9456\d/],
  ["the ID of a player", /agent_fake/],
  ["the ID of an entity", /-7770\d/],
  ["a fingerprint", /fp-secret/],
  ["the ID of the world", /parity-world|next-world/],
  ["a dimension", /minecraft:overworld|the_end/],
  ["a token", /parity-(?:admin|team|other|player|quin|rex|cre|gone)/],
  ["a receipt", /minecraft:\/\/operations/],
  [
    "an internal member",
    /\\*"(?:agent_id|identity|position|entity_id|generation|fingerprint|evidence|head_position|x|y|z|camera|rotation|movement|render|sampling|action_id|request_id|glance|captured_at|tick|senses|wait_events|dimension|states|support|bearing)\\*"\s*:/,
  ],
];

type Random = () => number;
/** What the pack says that a player sees now, without what the world itself adds. */
export type Scene = JsonObject;

const BLOCKS = ["stone", "oak_planks", "grass_block", "oak_door", "oak_log"];
const FACES = ["Up", "Down", "North", "South", "East", "West"];

/** A scene of everyday things and odd ones, the same for the same numbers. */
export function randomScene(next: Random, blocks = 24): Scene {
  const chance = (percent: number) => next() * 100 < percent;
  const of = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const between = (low: number, high: number) => low + next() * (high - low);
  const place = (dx: number, dy: number, dz: number) => ({
    x: Math.floor(HOME.x) + dx,
    y: HOME.y + dy,
    z: Math.floor(HOME.z) + dz,
  });
  const block = (floor: boolean): JsonObject => {
    const kind = floor ? of(BLOCKS.slice(0, 3)) : of(BLOCKS);
    const door = kind === "oak_door";
    return {
      position: floor
        ? place(Math.round(between(-3, 3)), -1, Math.round(between(-3, 3)))
        : place(
            Math.round(between(-9, 9)),
            Math.round(between(-3, 4)),
            Math.round(between(-9, 9))
          ),
      block: `minecraft:${kind}`,
      states: door
        ? {
            open_bit: of<Json>([true, false, false, 1]),
            ...(chance(60) ? { upper_block_bit: chance(50) } : {}),
          }
        : chance(20)
          ? { open_bit: chance(50) }
          : {},
      face: floor ? "Up" : of(FACES),
      distance: between(0.3, 9),
      ...(floor || chance(30)
        ? {
            support: {
              height: chance(80) ? 1 : of([0.5, 0.96, 0.0625, 1.5]),
              solid: chance(85),
            },
          }
        : {}),
      ...(door || chance(4)
        ? { panel_clearance: of([0.8125, 0.29, 0.57, 0.005, 1.005]) }
        : {}),
    };
  };
  const ground: JsonObject[] = [];
  // Often a whole floor, so that a way ahead exists.
  if (chance(60)) {
    const kind = of(BLOCKS.slice(0, 3));
    const height = chance(80) ? 1 : 0.96;
    for (let dx = -4; dx <= 4; dx++)
      for (let dz = -4; dz <= 4; dz++)
        if (!chance(2))
          ground.push({
            position: place(dx, -1, dz),
            block: `minecraft:${chance(8) ? "grass_block" : kind}`,
            states: {},
            face: "Up",
            distance: Math.hypot(dx, dz, 1.6),
            support: { height, solid: chance(98) },
          });
  }
  const seen = [
    ...ground,
    ...Array.from({ length: Math.floor(next() * blocks) }, () =>
      block(chance(30))
    ),
  ];
  const yaw = chance(40) ? of([0, 90, -90, 180, -180, 45]) : between(-180, 180);
  const pitch = chance(50) ? between(30, 80) : between(-90, 90);
  const visible = Array.from({ length: Math.floor(next() * 5) }, (_, i) => ({
    entity_id: `-7770${i}`,
    type: of(["minecraft:zombie", "minecraft:player", "pig"]),
    ...(chance(50) ? { name: of(["Zed", "Quin", 'a"b', "José 😀"]) } : {}),
    position: { x: HOME.x + i, y: HOME.y, z: HOME.z },
    distance: between(0, 40),
    bearing: between(-180, 180),
    ...(chance(60) ? { pitch: between(-90, 90) } : {}),
    ...(chance(30) ? { health: 7, max_health: 20, velocity: { x: 1 } } : {}),
  }));
  return {
    camera: {
      eye: { x: HOME.x, y: HOME.y + 1.62, z: HOME.z },
      yaw,
      pitch,
      fov: 80,
      maxDistance: 16,
    },
    blocks: seen,
    visible,
    ...(chance(70)
      ? { crosshair: { ...block(chance(30)), x: 0.5, y: 0.25, z: 1 } }
      : {}),
    ...(chance(40)
      ? {
          crosshair_entity: {
            type: "minecraft:cow",
            distance: between(0, 8),
            in_reach: chance(50),
            entity_id: "-77709",
          },
        }
      : {}),
    inventory: {
      selected_slot: Math.floor(next() * 9),
      slots: Array.from({ length: Math.floor(next() * 6) }, (_, slot) => ({
        slot,
        type: of(["minecraft:bow", "minecraft:bread", "minecraft:oak_log"]),
        count: 1 + Math.floor(next() * 64),
        fingerprint: `fp-secret-${slot}`,
        capability: "melee",
        ...(chance(40) ? { durability: Math.floor(next() * 300) } : {}),
        ...(chance(25)
          ? { enchantments: [{ id: "sharpness", level: 1 + (slot % 5) }] }
          : {}),
      })),
      ...(chance(80) ? { shield_equipped: chance(50) } : {}),
    },
    ...(chance(90) ? { hunger: Math.floor(next() * 21) } : {}),
    ...(chance(85) ? { on_ground: chance(90) } : {}),
    ...(chance(50)
      ? { effects: [{ id: "speed", amplifier: 0, duration: 100 }] }
      : {}),
    movement: { forward: true, backward: false },
  };
}

/** An event without its number. */
export type News = PlayerEvent extends infer E
  ? E extends PlayerEvent
    ? Omit<E, "id">
    : never
  : never;

export class PlayerWorld extends AgentWorld {
  /** What every player sees, or its own scene by its ID. */
  scene: Scene = randomScene(() => 0.5);
  readonly scenes = new Map<string, Scene>();
  /** Members that replace those of a whole view or of a state, after everything else. */
  oddView: JsonObject = {};
  oddState: JsonObject = {};
  /** A pack from before player tokens, and one from before views in receipts. */
  knowsPlayers = true;
  addsViews = true;
  /** Whether looking around fails at the end of an action. */
  blind = false;
  private inboxes = new Map<string, PlayerEvent[]>();
  private numbers = 0;

  private inbox(agent: string): PlayerEvent[] {
    let list = this.inboxes.get(agent);
    if (!list) this.inboxes.set(agent, (list = []));
    return list;
  }

  /** Has a player in the world that nobody controls, without any call. */
  add(identity: string, name: string): void {
    this.agents.set(identity, {
      identity,
      name,
      playerName: name,
      lifecycle: "alive",
      owner: "",
      gamemode: "survival",
      renewed: Date.now(),
      history: new Map(),
      queue: [],
      clock: 0,
      waits: new Map(),
      yaw: 45,
      createId: undefined,
      createSignature: "",
      appearance: undefined,
    });
  }

  override restart(generation: string): void {
    super.restart(generation);
    this.inboxes.clear();
    this.numbers = 0;
  }

  /** Something that a player hears or feels. It ends the player's wait. */
  tell(agent: string, news: News): void {
    const list = this.inbox(agent);
    list.push({ id: ++this.numbers, ...news } as PlayerEvent);
    if (list.length > 16) list.shift();
    const run = this.agents.get(agent)?.current;
    if (run?.result.action !== "wait") return;
    run.result.evidence["wake"] = news.kind === "damage" ? "health" : "event";
    run.over = true;
  }

  protected override planned(m: FakeAgent, input: AgentInput): Planned {
    const wanted = input as unknown as JsonObject;
    switch (wanted["action"]) {
      case "wait": {
        const list = this.inbox(m.identity);
        const after = (wanted["after"] ?? list.at(-1)?.id ?? 0) as number;
        const evidence = { after, wake: "timeout" };
        return list.some((e) => e.id > after)
          ? { ms: 0, evidence: { ...evidence, wake: "event" } }
          : { ms: wanted["duration_ms"] as number, evidence };
      }
      case "chat":
        for (const other of this.agents.values())
          if (other !== m && other.lifecycle === "alive")
            this.tell(other.identity, {
              kind: "chat",
              from: m.name,
              message: wanted["message"] as string,
            });
        return { ms: 0 };
      case "move": {
        const n = (wanted["duration_ms"] as number) / 777;
        return {
          ms: Math.min(wanted["duration_ms"] as number, 160),
          evidence: {
            initial_position: { ...HOME },
            final_position: {
              x: HOME.x + n * ((wanted["strafe"] as number) ?? 0),
              y: HOME.y,
              z: HOME.z + n * ((wanted["forward"] as number) ?? 0),
            },
          },
        };
      }
      case "attack":
        return { ms: 0, reason: "NO_TARGET: agent_fake9_a at 81235,71" };
      case "mine":
        return wanted["position"] ? super.planned(m, input) : { ms: 60 };
      case "block":
        return { ms: 90, reason: "minecraft:shield -77705" };
      default:
        return super.planned(m, input);
    }
  }

  protected override snapshot(m: FakeAgent, action?: AgentAction): JsonObject {
    const state = super.snapshot(m, action);
    const here = m.lifecycle !== "absent";
    return {
      ...state,
      entity_id: here ? "-77701" : null,
      ...(here
        ? {
            position: { ...HOME },
            head_position: { ...HOME, y: HOME.y + 1.62 },
            rotation: { x: 10.123456789, y: m.yaw },
            selected_slot: 3,
          }
        : {}),
      ...this.oddState,
    };
  }

  protected override observation(m: FakeAgent, task: AgentTask): unknown {
    const base = super.observation(m, task) as JsonObject;
    if (!task.access?.playerId) return base;
    const scene = this.scenes.get(m.identity) ?? this.scene;
    const personal = task.observation_profile === "personal";
    return {
      ...base,
      ...scene,
      ...(personal ? { blocks: [], visible: [] } : {}),
      senses: structuredClone(this.inbox(m.identity)),
      ...this.oddView,
    };
  }

  override executeTask(task: Task): TaskResult {
    if (task.type !== "agentOp" || !task.access?.playerId)
      return super.executeTask(task);
    if (!this.knowsPlayers) {
      // It sees a restricted caller that owns no player.
      const { playerId: _, ...access } = task.access;
      const known = { ...task, access } as AgentTask;
      delete known.observation_profile;
      return super.executeTask(known as Task);
    }
    const result = super.executeTask(task);
    const state = result.data as JsonObject | undefined;
    const action = state?.["action"] as JsonObject | undefined;
    if (!this.addsViews || task.op !== "command" || !task.access.playerId)
      return result;
    if (action?.["state"] !== "completed") return result;
    if (
      ["status", "inventory"].includes(task.input.action) &&
      !task.input.action_id
    )
      return result;
    const m = this.agents.get(task.access.playerId)!;
    const kind = action["action"] as string;
    if (
      !this.blind &&
      task.observation_profile === "full" &&
      ["turn", "move", "wait"].includes(kind)
    )
      state!["observation"] = this.observation(m, task) as Json;
    if (kind === "wait" && !state!["observation"])
      state!["wait_events"] = structuredClone(
        this.inbox(m.identity)
      ) as unknown as Json;
    return result;
  }
}
