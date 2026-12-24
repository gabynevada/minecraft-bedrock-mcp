/** Random and written questions for `policies.ts`. The same seed always makes the same ones. */
import type {
  AgentObservation,
  CombatEvidence,
  IncomingThreat,
  ObservedItem,
  Point,
} from "../../src/agent/protocol.js";
import {
  combatScenarioFixture,
  combatScenarios,
} from "../../tests/fixtures/jev-combat-scenarios.js";
import {
  huntPromptFixture,
  promptFixture,
} from "../../tests/fixtures/jev-prompt-fixtures.js";
import { randomFrom } from "./build-geometry.js";
import type { SessionScript, Step, Try } from "./policy-originals.js";

/** A request: a letter and its texts. */
export interface Ask {
  group: string;
  op: string;
  args: string[];
}
type Json = Record<string, unknown>;
export const NOW = 1_790_000_000_000;

export class Luck {
  private readonly next: () => number;
  constructor(seed: number) {
    this.next = randomFrom(seed);
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  between(lo: number, hi: number): number {
    return lo + this.next() * (hi - lo);
  }
  whole(lo: number, hi: number): number {
    return Math.floor(this.between(lo, hi + 1));
  }
  pick<T>(from: readonly T[]): T {
    return from[this.whole(0, from.length - 1)]!;
  }
  /** The value, or nothing. */
  maybe<T>(p: number, make: () => T): T | undefined {
    return this.chance(p) ? make() : undefined;
  }
  list<T>(lo: number, hi: number, make: (i: number) => T): T[] {
    return Array.from({ length: this.whole(lo, hi) }, (_, i) => make(i));
  }
}

// ── Observations ───────────────────────────────────────────────────────────

const ME = "me";
const IDS = ["ward", "foe", "wolf-2", "quarry-1", "quarry-2", "arrow", "-77"];
const TYPES = [
  "player",
  "zombie",
  "husk",
  "skeleton",
  "creeper",
  "wolf",
  "phantom",
];
const TEXTS = ['Ann "the" O\'Neill', "Gärtner 🐑", "a\\b\n\tc", "\u2028x", "…"];
/** Distances at which a rule changes, and a little beside them. */
const EDGES = [0, 0.5, 0.8, 2.6, 3, 4, 6, 8, 10, 16, 20, 24, 32];

function away(l: Luck): number {
  const edge = l.pick(EDGES);
  return l.chance(0.5)
    ? edge
    : l.chance(0.5)
      ? edge + l.pick([-0.01, 0.01, 0.001, 1e-9])
      : l.between(0, 28);
}
function around(l: Luck, at: Point): Point {
  const d = away(l);
  if (l.chance(0.4)) {
    const side = l.pick(["x", "y", "z"] as const);
    return { ...at, [side]: at[side] + (l.chance(0.5) ? d : -d) };
  }
  const angle = l.between(0, 2 * Math.PI);
  return {
    x: at.x + Math.sin(angle) * d,
    y: at.y + l.pick([0, 0, 0, 1, 2, 2.5, -1.4, 5]),
    z: at.z + Math.cos(angle) * d,
  };
}
const health = (l: Luck) =>
  l.pick([
    0.5,
    3,
    5.999,
    6,
    6.0001,
    9,
    10,
    10.5,
    15.999,
    16,
    18,
    20,
    l.between(0, 20),
  ]);

function item(l: Luck, slot: number): ObservedItem {
  const [type, capability] = l.pick([
    ["minecraft:iron_sword", "melee"],
    ["minecraft:iron_axe", "melee"],
    ["minecraft:iron_sword", "melee"],
    ["minecraft:bow", "bow"],
    ["minecraft:bow", "bow"],
    ["minecraft:arrow", undefined],
    ["minecraft:arrow", undefined],
    ["minecraft:potion", "healing"],
    ["minecraft:golden_apple", "regeneration"],
    ["minecraft:bread", "food"],
    ["minecraft:apple", "food"],
    ["minecraft:wheat_seeds", undefined],
    ["minecraft:dirt", undefined],
  ] as const);
  const potion = capability === "healing" || l.chance(0.05);
  return {
    slot,
    type,
    count: l.pick([0, 1, 1, 3, 16, 64]),
    ...(l.chance(0.92) ? { fingerprint: `${type}#${l.whole(0, 3)}` } : {}),
    ...(l.chance(0.6)
      ? { durability: l.pick([1, 249, 250, 384, 12.5, l.whole(0, 400)]) }
      : {}),
    ...(l.chance(0.3)
      ? {
          enchantments: l.list(0, 3, () => ({
            id: l.pick(["minecraft:sharpness", "minecraft:power", "x"]),
            level: l.whole(1, 5),
          })),
        }
      : {}),
    ...(potion
      ? {
          potion: {
            effect: l.pick(["minecraft:healing", "minecraft:strong_healing"]),
            delivery: "Consume",
            ...(l.chance(0.3) ? { duration: l.whole(0, 900) } : {}),
          },
        }
      : {}),
    ...(capability ? { capability } : {}),
  };
}

function evidence(l: Luck, tick: number, n: number): CombatEvidence {
  const attacker = l.maybe(0.85, () => l.pick([...IDS, ""]));
  return {
    event_id: `hit-${n}`,
    tick:
      tick - l.pick([0, 1, 40, 41, 100, 200, 201, 1000, -3, l.whole(0, 250)]),
    expires_at: NOW + l.pick([-1, 0, 1, 1000, 30000, 30000, 30000]),
    victim_id: l.pick([ME, ME, "ward", "ward", "foe", "stranger"]),
    ...(attacker === undefined ? {} : { attacker_id: attacker }),
    cause: l.pick([
      "entityAttack",
      "projectile",
      "hostile_approach",
      l.pick(TEXTS),
    ]),
    damage: l.pick([0, 1, 2.5, 7, l.between(0, 9)]),
  };
}
const threat = (l: Luck, tick: number): IncomingThreat => ({
  source_id: l.pick(IDS),
  kind: l.pick(["melee_approach", "melee_approach", "projectile_path"]),
  threatened_actor: l.pick(["guardian", "guardian", "ward"]),
  threatened_entity_id: l.pick([ME, "ward"]),
  urgency: l.pick(["watch", "high", "high"]),
  observed_tick: tick,
  expires_tick: tick + l.pick([-1, 0, 4]),
  prediction: "estimated",
  time_to_contact_ms: l.whole(0, 900),
  evidence: [l.pick(TEXTS)],
});

export type Job = "protect" | "hunt" | "simple";
const mostly = (l: Luck, p: number, yes: string, no: string[]) =>
  l.chance(p) ? yes : l.pick(no);

export function randomView(l: Luck, job: Job): AgentObservation {
  const tick = l.pick([0, 1, 1000, 123456, 1000.5]);
  const me: Point = l.chance(0.5)
    ? { x: 0, y: 64, z: 0 }
    : { x: l.between(-300, 300), y: l.whole(-60, 300), z: l.whole(-2e7, 2e7) };
  const ids = IDS.filter(() =>
    l.chance(job === "protect" && l.chance(0.5) ? 0.7 : 0.45)
  );
  const visible = [
    ...ids,
    ...(l.chance(0.08) ? [ME] : []),
    ...(l.chance(0.03) ? ["foe"] : []),
  ].map((entity_id) => {
    const position = around(l, me);
    return {
      entity_id,
      type: entity_id === "ward" ? "player" : l.pick(TYPES),
      ...(l.chance(0.3) ? { name: l.pick(TEXTS) } : {}),
      position,
      distance: l.chance(0.8)
        ? Math.hypot(position.x - me.x, position.z - me.z)
        : l.whole(0, 9),
      bearing: l.pick([0, 8, 8.5, -8.0001, 180, -179.5, l.between(-180, 180)]),
      ...(l.chance(0.6)
        ? { health: l.pick([1, 3, 20, 7.5]), max_health: 20 }
        : {}),
      ...(l.chance(0.5)
        ? {
            velocity: {
              x: l.pick([0, 0.03, -0.03, 0.2, l.between(-0.3, 0.3)]),
              y: 0,
              z: l.pick([0, -0.2, l.between(-0.3, 0.3)]),
            },
          }
        : {}),
      ...(l.chance(0.2) ? { facing: { x: 0, y: 0, z: 1 } } : {}),
    };
  });
  const incoming = l.maybe(0.6, () => ({
    tick: tick - l.pick([0, 0, 0, 1]),
    complete: false as const,
    threats: l.list(0, 3, () => threat(l, tick)),
  }));
  const events = l.chance(0.25)
    ? []
    : l.list(0, l.chance(0.1) ? 14 : 5, (n) => evidence(l, tick, n));
  const shared = {
    registration: mostly(l, 0.95, "reg", ["other", ""]),
    events,
    incomplete: l.chance(0.05),
    ...(incoming ? { incoming } : {}),
    ...(l.chance(0.02) ? { reason: "TARGET_DIMENSION_CHANGED" } : {}),
  };
  const slots = l
    .list(0, l.chance(0.1) ? 36 : 9, (i) => i)
    .filter(() => l.chance(0.8))
    .map((slot) => item(l, l.chance(0.03) ? 0 : slot));
  return {
    generation: "g",
    tick,
    captured_at: NOW - l.pick([5, 0, -100, 60001]),
    self: {
      identity: "i",
      ...(l.chance(0.97) ? { agent_id: "agent-1" } : {}),
      generation: "g",
      lifecycle: mostly(l, 0.97, "alive", ["dead", "absent"]) as "alive",
      player_name: "Guard",
      display_name: null,
      entity_id: l.chance(0.98) ? ME : null,
      ...(l.chance(0.97) ? { position: me } : {}),
      ...(l.chance(0.9) ? { health: health(l) } : {}),
      action: l.chance(0.9)
        ? null
        : {
            action_id: "x",
            action: "move",
            state: "running",
            reason: null,
            elapsed_ticks: 1,
            evidence: {},
          },
      ...(l.chance(0.6)
        ? {
            navigation: {
              state: l.pick(["holding", "walking", "blocked", "airborne"]),
              ...(l.chance(0.95) ? { registration: "reg" } : {}),
              ...(l.chance(0.95)
                ? { expires_tick: tick + l.pick([0, 1, 80]) }
                : {}),
              replans: 0,
              failed_plans: 0,
              stalled_ticks: 0,
              useful_distance: 0,
              recovery_attempts: 0,
              teleports: 0,
            },
          }
        : {}),
    },
    camera: {
      eye: { ...me, y: me.y + 1.62 },
      yaw: l.pick([0, 45, 90, -135, 180, l.between(-180, 180)]),
      pitch: l.pick([0, 10, 10.1, -30, l.between(-89, 89)]),
      fov: 80,
      maxDistance: 16,
    },
    blocks: [],
    visible,
    inventory: {
      selected_slot: l.pick([0, 0, 1, 3, 8, 12]),
      slots,
      ...(l.chance(0.6) ? { shield_equipped: l.chance(0.75) } : {}),
    },
    movement: {
      forward: l.chance(0.7),
      backward: l.chance(0.7),
      ...(l.chance(0.9) ? { left: l.chance(0.7) } : {}),
      ...(l.chance(0.9) ? { right: l.chance(0.7) } : {}),
    },
    sampling: {
      rays: 45,
      entity_limit: 32,
      complete: false,
      ...(l.chance(0.7) ? { profile: l.pick(["combat", "escort"]) } : {}),
    },
    ...(l.chance(0.8) ? { hunger: l.pick([0, 6, 15, 15.5, 16, 20]) } : {}),
    ...(l.chance(0.8) ? { on_ground: l.chance(0.7) } : {}),
    ...(l.chance(0.7)
      ? {
          effects: l.list(0, 2, () => ({
            id: l.pick([
              "minecraft:regeneration",
              "regeneration",
              "speed",
              "minecraft:poison",
            ]),
            amplifier: 0,
            duration: l.pick([0, 80, 1.5]),
          })),
        }
      : {}),
    ...(job === "protect" && l.chance(0.98)
      ? {
          protection: {
            ...shared,
            player_entity_id: "ward",
            player_name: l.pick(TEXTS),
            observed_damage: l.pick([0, 3, 7.25]),
            ...(l.chance(0.7) ? { observed_self_damage: l.whole(0, 9) } : {}),
            ...(l.chance(0.7)
              ? {
                  tracking: {
                    state: l.pick(["tracking", "searching"]),
                    last_seen_tick: tick - l.pick([0, 5, 100, 101]),
                    last_seen_position: around(l, me),
                    reacquisitions: 0,
                  },
                }
              : {}),
            ...(l.chance(0.4)
              ? {
                  remembered_attackers: l.list(0, 2, () => ({
                    entity_id: l.pick(IDS),
                    type: "husk",
                    position: around(l, me),
                    age_ticks: l.whole(0, 90),
                  })),
                }
              : {}),
          },
        }
      : {}),
    ...(job === "hunt" && l.chance(0.98)
      ? {
          hunt: {
            ...shared,
            quarry: l.list(0, 4, (i) => ({
              name: ["Quarry", "Anna", "Bob", "Eve", "Q5"][i]!,
              ...(l.chance(0.85)
                ? {
                    entity_id: l.chance(0.95)
                      ? ["quarry-1", "quarry-2", "foe", "wolf-2", "arrow"][i]!
                      : "quarry-1",
                  }
                : {}),
              state: mostly(l, 0.75, "hunting", [
                "killed",
                "grace",
                "offline",
              ]) as "hunting",
              kills: l.whole(0, 2),
              ...(l.chance(0.6)
                ? {
                    last_seen: {
                      position: around(l, me),
                      tick: tick - l.pick([0, 20, 20, 400]),
                    },
                  }
                : {}),
            })),
            kills: l.list(0, 2, (i) => ({
              kill_id: `k${i}`,
              tick,
              quarry_id: "q",
              name: "Quarry",
              cause: "entityAttack",
            })),
            observed_self_damage: l.pick([0, 2.5]),
            observed_quarry_damage: l.pick([0, 11]),
            hunting_from: NOW + l.pick([-1000, -1, 0, 0, 0, -5, 1]),
          },
        }
      : {}),
  };
}

// ── Mutations ──────────────────────────────────────────────────────────────

/** Members that the protocol makes optional wherever they stand. */
const OPTIONAL = new Set([
  "agent_id",
  "health",
  "max_health",
  "navigation",
  "velocity",
  "facing",
  "fingerprint",
  "durability",
  "enchantments",
  "potion",
  "capability",
  "shield_equipped",
  "hunger",
  "on_ground",
  "effects",
  "left",
  "right",
  "profile",
  "attacker_id",
  "incoming",
  "tracking",
  "remembered_attackers",
  "last_seen",
  "reason",
]);

/** The same with one to four values changed, but none of another type. */
export function mutated(l: Luck, view: AgentObservation): AgentObservation {
  const copy = structuredClone(view) as unknown as Json;
  const spots: [Json | unknown[], string | number][] = [];
  const texts: string[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    for (const key of Object.keys(node)) {
      const at = Array.isArray(node) ? Number(key) : key;
      const value = (node as Json)[key];
      spots.push([node as Json, at]);
      if (typeof value === "string") texts.push(value);
      walk(value);
    }
  };
  walk(copy);
  for (let i = l.whole(1, 4); i > 0; i--) {
    const [node, key] = l.pick(spots);
    const value = (node as Json)[key];
    if (Array.isArray(node)) {
      if (typeof value !== "object" || l.chance(0.5)) continue;
      if (l.chance(0.5)) node.splice(key as number, 1);
      else node.push(structuredClone(value));
    } else if (OPTIONAL.has(String(key)) && l.chance(0.4)) delete node[key];
    else if (typeof value === "number")
      node[key] = l.pick([
        0,
        1,
        -1,
        value + 1,
        value - 1,
        value * 2,
        -value,
        value + 0.1,
        1e-7,
        123456789.125,
        l.pick(EDGES),
      ]);
    else if (typeof value === "boolean") node[key] = !value;
    else if (typeof value === "string" && key !== "generation")
      node[key] = l.chance(0.8) ? l.pick(texts) : l.pick(TEXTS);
  }
  return copy as unknown as AgentObservation;
}

// ── Goals ──────────────────────────────────────────────────────────────────

const some = (l: Luck, members: Record<string, () => unknown>, p = 0.5): Json =>
  Object.fromEntries(
    Object.entries(members).flatMap(([k, make]) =>
      l.chance(p) ? [[k, make()]] : []
    )
  );

export function randomGoal(l: Luck, job: "protect" | "hunt"): Json {
  if (job === "hunt")
    return {
      type: "hunt",
      players: ["Quarry", "Anna", "Bob"].slice(0, l.whole(1, 3)),
      ...some(l, {
        until: () => l.pick(["first_kill", "all_killed", "limit"]),
        allow_retaliation: () => l.pick(["none", "mobs", "mobs_and_players"]),
        arena: () => ({
          center: { x: l.whole(-9, 9), y: 64, z: l.whole(-9, 9) },
          radius: l.pick([8, 8.5, 32, 53.4, 256]),
        }),
        give_up_after_ms: () => 10000,
        head_start_ms: () => l.whole(0, 120000),
        announce: () => l.chance(0.5),
      }),
    };
  const persistent = l.chance(0.2);
  return {
    type: "protect",
    ...(persistent || l.chance(0.3)
      ? { player: "Ward" }
      : { player_entity_id: "ward" }),
    ...some(l, {
      follow_distance: () => l.pick([2, 3, 4, 8, 2.5]),
      max_chase_distance: () => l.pick([8, 10, 20, 32]),
      defensive_movement: () => l.chance(0.8),
      allow_player_retaliation: () => l.chance(0.5),
      engage_hostiles: () => l.chance(0.7),
      hostile_radius: () => l.pick([3, 7.5, 16]),
      calm_check_ms: () => l.pick([0, 15000]),
    }),
    ...(persistent
      ? {
          persistent,
          ...some(l, {
            navigation: () => ({
              recovery: l.pick(["never", "walk_then_teleport"]),
            }),
          }),
        }
      : {}),
  };
}

const ACTIVITIES = [
  "attacker_0",
  "attacker_1",
  "recover",
  "escape",
  "escort",
  "regroup",
  "defend",
  "quarry_0",
  "quarry_1",
  "defend_0",
  "nothing",
];
const OPTIONS = [
  "melee_0",
  "melee_1",
  "bow_1",
  "bow_2",
  "unarmed",
  "slot_2",
  "slot_3",
  "slot_4",
  "backward",
  "left",
  "right_slot_3",
  "watch",
  "follow",
  "approach",
  "shield",
  "brace",
  "pursue",
  "reassess",
  "reassess",
  "invented",
];
const sure = (l: Luck) => l.pick([0, 0.2, 0.9, 1, 1, 1.01, -0.1]);
export function randomBatch(l: Luck): Json {
  const answers: Json = {};
  const say = (id: string, choice: string) => {
    const probabilities = l.maybe(0.6, () => ({ [choice]: 0.75, other: 0.25 }));
    answers[id] = {
      choice,
      confidence: l.chance(0.8) ? 0.8 : sure(l),
      ...(probabilities ? { probabilities } : {}),
    };
  };
  if (l.chance(0.97)) say("activity", l.pick(ACTIVITIES));
  for (const id of ACTIVITIES) if (l.chance(0.9)) say(id, l.pick(OPTIONS));
  return {
    answers,
    inputTokens: l.whole(0, 9000),
    ...(l.chance(0.9) ? { model: l.pick(["jev-1.14.0", ""]) } : {}),
  };
}

const memory = (l: Luck): Json => ({
  index: l.whole(0, 40),
  searched: some(l, { Quarry: () => 980, Anna: () => 1000, Bob: () => 0 }, 0.4),
  ...(l.chance(0.3) ? { origin: { x: 5, y: 60, z: -7.5 } } : {}),
  ...(l.chance(0.3)
    ? { blocked: l.pick(["quarry-1", "quarry-2", "foe"]) }
    : {}),
});
const followup = (l: Luck) => ({
  source_action_id: "s",
  threat_id: "foe",
  current_distance: l.between(3, 9),
  remaining_window_ms: l.whole(0, 1500),
  observed_tick: 1000,
});

// ── The requests ───────────────────────────────────────────────────────────

const ask = (group: string, op: string, ...args: unknown[]): Ask => ({
  group,
  op,
  args: args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))),
});

/** Questions about combat plans: from the fixtures of the tests, and random ones. */
export function combatAsks(l: Luck, count: number): Ask[] {
  const out: Ask[] = [];
  const add = (
    group: string,
    goal: Json,
    view: AgentObservation,
    newer?: AgentObservation
  ) =>
    out.push(
      ask(
        group,
        "C",
        goal,
        view,
        String(NOW),
        memory(l),
        Array.from({ length: 4 }, () => randomBatch(l)),
        newer ?? "",
        goal["type"] === "protect" && l.chance(0.15) ? followup(l) : ""
      )
    );
  const fixtures: [Json, AgentObservation][] = [];
  const real = Date.now;
  Date.now = () => NOW;
  for (const scenario of combatScenarios) {
    const f = combatScenarioFixture(scenario);
    fixtures.push([
      f.hunt
        ? { type: "hunt", players: ["Quarry"] }
        : {
            type: "protect",
            player_entity_id: "ward",
            max_chase_distance: 10,
          },
      f.view,
    ]);
  }
  for (const kind of ["melee", "bow", "heal"] as const)
    fixtures.push(
      [{ type: "protect", player_entity_id: "ward" }, promptFixture(kind)],
      [{ type: "hunt", players: ["Quarry"] }, huntPromptFixture(kind)]
    );
  Date.now = real;
  for (const [goal, view] of fixtures)
    add("combat plans, fixtures", goal, view, mutated(l, view));
  for (let i = 0; i < count; i++) {
    const job = i % 2 ? "protect" : "hunt";
    if (i % 5 === 0) {
      const [goal, view] = l.pick(fixtures);
      const changed = mutated(l, view);
      const own =
        goal["type"] === "protect"
          ? { ...randomGoal(l, "protect") }
          : randomGoal(l, "hunt");
      add(
        "combat plans, mutated fixtures",
        l.chance(0.5) ? goal : own,
        changed,
        mutated(l, changed)
      );
    } else {
      const view = randomView(l, job);
      add(
        `${job} plans, random`,
        randomGoal(l, job),
        view,
        l.chance(0.4) ? mutated(l, view) : undefined
      );
    }
  }
  return out;
}

/** Questions about follow, farm and retreat. */
export function simpleAsks(l: Luck, count: number): Ask[] {
  const out: Ask[] = [];
  const place = { x: 3, y: 64, z: -2 };
  const progress = () => ({
    harvested: l.chance(0.4),
    failures: l.pick([0, 0, 0, 0, 1, 2]),
    searches: l.pick([0, 0, 1, 2, 3, 4, 7, 8]),
  });
  const blockText = () =>
    l.pick([
      undefined,
      null,
      "null",
      "not JSON",
      '"text"',
      5,
      JSON.stringify({ type: "minecraft:wheat", states: { growth: 7 } }),
      JSON.stringify({ type: "minecraft:wheat", states: { growth: 7 } }),
      JSON.stringify({ type: "minecraft:wheat", states: { growth: 0 } }),
      JSON.stringify({ type: "minecraft:air" }),
      JSON.stringify({ type: "minecraft:air" }),
    ]);
  for (let i = 0; i < count; i++) {
    const kind = l.pick(["follow", "farm", "farm", "retreat"]);
    const goal: Json =
      kind === "follow"
        ? {
            type: kind,
            entity_id: l.pick(IDS),
            ...some(l, { distance: () => l.pick([2, 3, 8, 2.5]) }),
          }
        : kind === "farm"
          ? { type: kind, position: place }
          : {
              type: kind,
              ...some(l, {
                entity_types: () => l.list(1, 3, () => l.pick(TYPES)),
                distance: () => l.pick([3, 6, 16]),
              }),
            };
    const view = randomView(l, "simple");
    if (kind === "farm") {
      if (l.chance(0.85))
        view.blocks.push({
          position: place,
          block: mostly(l, 0.85, "minecraft:wheat", ["minecraft:carrots"]),
          states: l.pick([
            { growth: 7 },
            { growth: 7, b: true, a: "x" },
            { growth: 7 },
            { growth: 6 },
            { growth: "7" },
            {},
          ]) as Record<string, number>,
          face: "Up",
          distance: l.pick([2, 4.5, 4.6]),
        });
      if (l.chance(0.8))
        view.blocks.push({
          position: { ...place, y: 63 },
          block: mostly(l, 0.85, "minecraft:farmland", ["minecraft:dirt"]),
          states: {},
          face: "Up",
          distance: l.pick([2, 4.5, 4.6]),
        });
      if (l.chance(0.6))
        view.inventory.slots.push({
          slot: l.pick([0, 0, 0, 3, 9, 12]),
          type: "minecraft:wheat_seeds",
          count: l.pick([1, 5, 0]),
        });
      if (l.chance(0.5)) view.inventory.selected_slot = 0;
    }
    const evidenceOf = Object.fromEntries(
      ["before", "after"].flatMap((name) => {
        const text = blockText();
        return text === undefined ? [] : [[name, text]];
      })
    );
    out.push(
      ask(
        "follow, farm and retreat",
        "M",
        goal,
        view,
        progress(),
        some(l, {
          allow_block_breaking: () => l.chance(0.85),
          threat_response: () => l.pick(["ignore", "retreat"]),
          threat_distance: () => l.pick([3, 6, 16]),
          threat_types: () => l.list(1, 3, () => l.pick(TYPES)),
        }),
        { retreating: l.chance(0.3), retreat: progress() },
        {
          action: {
            action_id: "x",
            action: "",
            state: mostly(l, 0.8, "completed", ["failed", "cancelled"]),
            reason: null,
            elapsed_ticks: 3,
            evidence: evidenceOf,
          },
        }
      )
    );
  }
  return out;
}

/** Questions about small rules, on random observations. */
export function ruleAsks(l: Luck, count: number): Ask[] {
  return Array.from({ length: count }, (_, i) => {
    const job = i % 3 ? "protect" : "hunt";
    const view = randomView(l, job);
    if (i % 3 === 1) {
      // Nearly quiet, so that each reason for it to end shows on its own.
      view.sampling.profile = "escort";
      view.self.health = l.pick([20, 20, 10, 10.1]);
      const p = view.protection;
      if (p) {
        p.events = l.chance(0.8) ? [] : p.events;
        p.incoming = { tick: view.tick, complete: false, threats: [] };
        if (l.chance(0.1)) p.incoming.threats = [threat(l, view.tick)];
        p.tracking ??= {
          state: "tracking",
          last_seen_tick: 0,
          last_seen_position: { x: 0, y: 0, z: 0 },
          reacquisitions: 0,
        };
      }
      if (l.chance(0.8) && view.self.navigation)
        view.self.navigation.expires_tick = view.tick + 80;
      if (l.chance(0.05)) delete view.self.navigation?.expires_tick;
    }
    return ask(
      "small rules",
      "R",
      view,
      "reg",
      String(NOW),
      ["Quarry", "Anna", "Bob"].filter(() => l.chance(0.5)),
      l.pick(["", "ward-7"]),
      randomGoal(l, job)
    );
  });
}

// ── Requests to the tool ───────────────────────────────────────────────────

/** As long as a real one, because the requests have a size limit. */
const PICTURE_ID = "123e4567-e89b-12d3-a456-426614174000";
const GOAL_ID = "123e4567-e89b-42d3-a456-426614174000";
const start = (goal: Json, more: Json = {}): Json => ({
  action: "start",
  agent: "Ann",
  request_id: "r",
  goal,
  ...more,
});
const farm = { type: "farm", position: { x: 1, y: -2, z: 3 } };
const digs = { behavior: { allow_block_breaking: true } };
const ward = { type: "protect", player: "Ward" };
const guard = { ...ward, persistent: true };
const hunt = { type: "hunt", players: ["Q"] };

const WRITTEN: Json[] = [
  start({ type: "follow", entity_id: "e" }),
  start({ type: "follow", entity_id: "e", distance: 2 }),
  start({ type: "follow", entity_id: "e", distance: 1.99 }),
  start({ type: "follow", entity_id: "e", distance: 8.01 }),
  start({ type: "follow", entity_id: "" }),
  start({ type: "follow" }),
  start({ type: "follow", entity_id: "e", extra: 1 }),
  start({ type: "follow", entity_id: "e" }, { decision: "rules" }),
  start({ type: "follow", entity_id: "e" }, { decision: "jev" }),
  start({ type: "follow", entity_id: "e" }, { decision: "other" }),
  start(farm, digs),
  start(farm),
  start(farm, { behavior: {} }),
  start(farm, { behavior: { allow_block_breaking: false } }),
  start({ type: "farm", position: { x: 1.5, y: 0, z: 0 } }, digs),
  start({ type: "farm", position: { x: 1, y: 0 } }, digs),
  start({ type: "farm", position: { x: 1, y: 0, z: 0, w: 0 } }, digs),
  start({ type: "farm", position: { x: 2 ** 53, y: 0, z: 0 } }, digs),
  start({ type: "farm" }, digs),
  start({ type: "retreat" }),
  start({ type: "retreat", entity_types: [] }),
  start({ type: "retreat", entity_types: ["cave_spider"], distance: 3 }),
  start({ type: "retreat", entity_types: ["Zombie"] }),
  start({ type: "retreat", entity_types: [""] }),
  start({ type: "retreat", entity_types: Array(17).fill("a") }),
  start({ type: "retreat", entity_types: "zombie" }),
  start({ type: "retreat", entity_types: [5] }),
  start({ type: "dance" }),
  start({}),
  start(ward),
  start({ ...ward, player: "🐑".repeat(128) }),
  start({ ...ward, player: "🐑".repeat(129) }),
  start({ ...ward, player: "" }),
  start({ ...ward, player: null }),
  start({ ...ward, player_entity_id: "e" }),
  start({ type: "protect" }),
  start({ type: "protect", player_entity_id: "e" }),
  start({ type: "protect", player_entity_id: "e", persistent: true }),
  start({ type: "protect", player_entity_id: "e", persistent: false }),
  start({ ...ward, follow_distance: 8, max_chase_distance: 8 }),
  start({ ...ward, follow_distance: 8, max_chase_distance: 7.9 }),
  start({ ...ward, max_chase_distance: 33 }),
  start({ ...ward, aggression_ttl_ms: 999 }),
  start({ ...ward, aggression_ttl_ms: 1000.5 }),
  start({ ...ward, lost_contact_timeout_ms: 10001 }),
  start({ ...ward, hostile_radius: 2 }),
  start({ ...ward, calm_check_ms: 0, engage_hostiles: true }),
  start({ ...ward, calm_check_ms: -1 }),
  start({ ...ward, defensive_movement: "yes" }),
  start({ ...ward, navigation: { recovery: "never" } }),
  start({ ...ward, navigation: { recovery: "walk_then_teleport" } }),
  start({ ...ward, navigation: {} }),
  start({ ...ward, navigation: { recovery: "never", x: 1 } }),
  start({ ...ward, resupply: { x: 1, y: 2, z: 3 } }),
  start(guard, { limits: { duration_ms: 86400000, max_actions: 100000 } }),
  start(guard, { limits: { duration_ms: 86400001 } }),
  start({ ...guard, resupply: { x: 1, y: 2, z: 3 } }),
  start({ ...guard, resupply: { x: 1, y: 2.5, z: 3 } }),
  start({ ...guard, navigation: { recovery: "walk_then_teleport" } }),
  start(ward, { limits: { duration_ms: 300000, max_actions: 1000 } }),
  start(ward, { limits: { duration_ms: 300001 } }),
  start(ward, { limits: { max_actions: 1001 } }),
  start(ward, { limits: { max_model_calls: 0 } }),
  start(ward, { limits: { max_model_calls: 10001 } }),
  start(ward, { limits: { duration_ms: 99 } }),
  start(ward, { limits: { more: 1 } }),
  start(ward, { limits: null }),
  start(ward, { decision: "auto" }),
  start(ward, { decision: "jev" }),
  start(ward, { behavior: { threat_response: "ignore" } }),
  start(ward, { behavior: { threat_response: "retreat" } }),
  start(ward, { behavior: { avoid_water: false } }),
  start(ward, { behavior: { threat_distance: 17 } }),
  start(ward, { behavior: { threat_types: ["a", "b_c"] } }),
  start(ward, { behavior: [] }),
  start(hunt),
  start({ type: "hunt", players: [] }),
  start({ type: "hunt", players: ["a", "a"] }),
  start({ type: "hunt", players: ["a", ""] }),
  start({ type: "hunt", players: "abcdefghi".split("") }),
  start({ type: "hunt", players: "abcdefgh".split("") }),
  start({ ...hunt, tracking: "sight" }),
  start({ ...hunt, tracking: "compass" }),
  start({ ...hunt, head_start_ms: 120001 }),
  start({ ...hunt, until: "never" }),
  start({ ...hunt, give_up_after_ms: 9999 }),
  start({ ...hunt, give_up_after_ms: 3600000, announce: false }),
  start({ ...hunt, arena: { center: { x: 0, y: 0, z: 0 }, radius: 8 } }),
  start({ ...hunt, arena: { center: { x: 0, y: 0, z: 0 }, radius: 7 } }),
  start({ ...hunt, arena: { center: { x: 0, y: 0, z: 0 } } }),
  start({ ...hunt, arena: { center: { x: 0.5, y: 0, z: 0 }, radius: 9 } }),
  start(hunt, { limits: { duration_ms: 300001 } }),
  start(hunt, { behavior: { threat_response: "retreat" } }),
  start(hunt, { decision: "rules" }),
  start(ward, { agent_id: "x" }),
  { action: "start", agent_id: "x", request_id: "r", goal: ward },
  {
    action: "start",
    agent_id: "x".repeat(81),
    request_id: "r",
    goal: ward,
  },
  { action: "start", request_id: "r", goal: ward },
  start(ward, { agent: "with space" }),
  start(ward, { agent: "a".repeat(33) }),
  start(ward, { agent: "" }),
  start(ward, { request_id: "" }),
  start(ward, { request_id: "x".repeat(129) }),
  { action: "start", agent: "a", goal: ward },
  { action: "start", agent: "a", request_id: "r" },
  start(ward, { extra: true }),
  { action: "list" },
  { action: "list", goal_id: GOAL_ID },
  { action: "wait", goal_id: GOAL_ID },
  { action: "wait", goal_id: GOAL_ID, wait_ms: 0 },
  { action: "wait", goal_id: GOAL_ID, wait_ms: 10001 },
  { action: "wait", goal_id: GOAL_ID, wait_ms: 1.5 },
  { action: "wait" },
  ...["status", "pause", "resume", "cancel"].map((action) => ({
    action,
    goal_id: GOAL_ID,
  })),
  { action: "status", goal_id: GOAL_ID.toUpperCase() },
  { action: "status", goal_id: GOAL_ID.replace("-4", "-9") },
  { action: "status", goal_id: GOAL_ID.replace("-a", "-c") },
  { action: "status", goal_id: `${GOAL_ID}0` },
  { action: "status", goal_id: GOAL_ID.replace("e", "g") },
  { action: "status", goal_id: "00000000-0000-0000-0000-000000000000" },
  { action: "status", goal_id: "ffffffff-ffff-ffff-ffff-ffffffffffff" },
  { action: "status", goal_id: GOAL_ID, wait_ms: 5 },
  { action: "update", goal_id: GOAL_ID, behavior: {} },
  { action: "update", goal_id: GOAL_ID, ...digs },
  {
    action: "update",
    goal_id: GOAL_ID,
    behavior: { threat_response: "retreat", threat_distance: 3.5 },
  },
  { action: "update", goal_id: GOAL_ID },
  { action: "sing" },
  {},
];

/** Requests to the tool: written ones, and ones with a few members changed. */
export function requestAsks(l: Luck, count: number): Ask[] {
  const out = WRITTEN.map((r) => ask("tool requests, written", "G", r));
  const odd = [
    null,
    0,
    -1,
    1.5,
    1000,
    1e9,
    "",
    "a",
    "never",
    "ignore",
    "limit",
    true,
    false,
    [],
    ["a"],
    {},
  ];
  for (let i = 0; i < count; i++) {
    const r = structuredClone(l.pick(WRITTEN));
    const nodes: Json[] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      nodes.push(node as Json);
      Object.values(node).forEach(walk);
    };
    walk(r);
    const node = l.pick(nodes);
    const keys = Object.keys(node);
    if (l.chance(0.25) && !Array.isArray(node)) node["more"] = 1;
    else if (keys.length) {
      const key = l.pick(keys);
      if (l.chance(0.4) && !Array.isArray(node)) delete node[key];
      else node[key] = l.pick(odd);
    }
    out.push(ask("tool requests, mutated", "G", r));
  }
  return out;
}

// ── Payloads, answers, turns and texts ─────────────────────────────────────

const CLAUSES = [
  "Equip minecraft:iron_sword and approach on checked ground when it is safe to do so",
  "short one",
  "durability=250",
  "This clause is repeated in many criteria and long enough to be worth a reference",
  "x".repeat(44),
  "x".repeat(45),
  `${"🐑".repeat(22)}a`,
  `${"🐑".repeat(22)}`,
  "ends with a point. ",
  'says "so"',
];
function payloadAsk(l: Luck): Ask {
  // Close to the limits of 32,000 and 48,000 bytes, where the text is shortened or refused.
  const size = l.pick([10, 2000, 12000, 30000, 31000, 31500, 32000, 45000]);
  const unit = l.pick(["x", "é", "地", "🐑", '"', "\n"]);
  const state = {
    note: unit.repeat(Math.floor((size * l.between(0.2, 1)) / unit.length / 2)),
    n: l.between(-1, 1),
  };
  const text = () =>
    l.list(1, 9, () => l.pick(CLAUSES)).join(l.pick(["; ", ". "])) +
    l.pick(["", ".", "; ", ". "]);
  const questions = Object.fromEntries(
    l.list(1, 8, (i) => [
      l.pick(["activity", "q é", `attacker_${i}`]) + i,
      {
        instructions: text(),
        options: Object.fromEntries(
          l.list(1, l.chance(0.3) ? 32 : 6, (k) => [`option_${k}`, text()])
        ),
      },
    ])
  );
  if (l.chance(0.06))
    return ask(
      "request bodies",
      "J",
      "m",
      state,
      l.pick([
        {},
        { a: { instructions: "", options: {} } },
        Object.fromEntries(
          Array.from({ length: 9 }, (_, i) => [
            `q${i}`,
            { instructions: "", options: { a: "" } },
          ])
        ),
        {
          a: {
            instructions: "",
            options: Object.fromEntries(
              Array.from({ length: 33 }, (_, i) => [`o${i}`, ""])
            ),
          },
        },
      ]),
      "",
      "id"
    );
  const picture = l.maybe(0.2, () =>
    "iVBO".repeat(l.pick([1, 50, 175000, 175001]))
  );
  return picture
    ? ask("request bodies", "J", "m", state, questions, picture, PICTURE_ID)
    : ask("request bodies", l.pick(["P", "J"]), "m", state, questions, "", "");
}

/** An answer of the service, mostly nearly right. */
function answerAsk(l: Luck): Ask {
  const names = l.chance(0.7) ? ["action"] : ["activity", "escape", "action"];
  const questions = Object.fromEntries(
    names.map((id) => [
      id,
      {
        instructions: "",
        options: Object.fromEntries(
          ["left", "right", "wait"]
            .slice(0, l.whole(1, 3))
            .map((k) => [k, `go ${k}`])
        ),
      },
    ])
  );
  const answers: Json = {};
  for (const [id, q] of Object.entries(questions)) {
    const keys = Object.keys(q.options);
    const shares = keys.map(() => l.between(0.1, 1));
    const sum = shares.reduce((a, b) => a + b, 0);
    const probabilities = Object.fromEntries(
      keys.map((k, i) => [
        k,
        (shares[i]! / sum) * l.pick([1, 1, 1, 1, 0.98, 1.02, 0.96, 1.04]),
      ])
    );
    const top = keys.toSorted((a, b) => probabilities[b]! - probabilities[a]!);
    answers[id] = {
      type: "choice",
      choice: l.chance(0.9) ? top[0] : l.pick([...keys, "other"]),
      confidence: l.pick([0, 0.5, 1]),
      probabilities,
    };
  }
  const body: Json = {
    model: "jev-9",
    answers,
    usage: { input_tokens: l.pick([0, 42, 1e6]) },
  };
  let text: string;
  if (l.chance(0.5)) {
    // One thing is wrong, or only odd.
    const spots: [Json, string][] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      for (const key of Object.keys(node)) {
        spots.push([node as Json, key]);
        walk((node as Json)[key]);
      }
    };
    walk(body);
    const [node, key] = l.pick(spots);
    const how = l.whole(0, 3);
    if (how === 0) delete node[key];
    else if (how === 1)
      node[key] = l.pick([null, 1.5, -1, "a", [], {}, true, 2 ** 53]);
    else if (how === 2)
      node[l.pick(["extra", "0", "__other"])] = l.pick([1, "x", {}, null]);
    else node[key] = structuredClone(node[key]);
    text = JSON.stringify(body);
  } else text = JSON.stringify(body);
  if (l.chance(0.1))
    text = l.pick([
      "",
      "null",
      "[]",
      '"text"',
      "{",
      `${text}x`,
      `\ufeff${text}`,
      ` ${text}\n`,
      text.slice(0, -1),
      text.replace('"model"', '"model":"first","model"'),
      text.replace('"answers":{', '"answers":{"__proto__":{},'),
      text.replace("jev-9", "jev\\u002d9"),
      text.replace("jev-9", ""),
    ]);
  return ask("answers of the service", "A", text, questions);
}

function turnAsk(l: Luck): Ask {
  let at = 0;
  const events: unknown[][] = [];
  let asked = 0;
  for (let i = l.whole(3, 40); i > 0; i--) {
    at += l.pick([0, 0, 1, 5, 100, 400, 1000]);
    const what = l.pick(["ask", "ask", "ask", "cancel", "release", "release"]);
    if (what === "ask") {
      events.push([
        at,
        what,
        l.pick([null, "a", "b", "c", "d", "e"]),
        l.chance(0.5),
        l.pick([null, null, at + 50, at + 3000, at, at - 1]),
      ]);
      asked++;
    } else if (asked) events.push([at, what, l.whole(0, asked - 1)]);
  }
  events.push([at + 5000, "end"]);
  return ask("turns", "S", [
    l.pick([1, 1, 2, 4]),
    l.pick([1, 2, 5, 32]),
    l.pick([1, 100, 1000]),
    events,
  ]);
}

export function serviceAsks(l: Luck, count: number): Ask[] {
  const out: Ask[] = [];
  for (let i = 0; i < count; i++) {
    if (i % 4 === 0) out.push(payloadAsk(l));
    out.push(answerAsk(l), turnAsk(l));
  }
  for (const bad of [
    [0, 1, 1000],
    [1, 0, 1000],
    [1, 1, 0],
  ])
    out.push(ask("turns", "S", [...bad, []]));
  for (const most of [0, 1, 3])
    out.push(
      ask("budgets", "B", [most, [true, false, true, true, false, true]])
    );
  for (const [key, model] of [
    ["", "none"],
    ["k", "none"],
    ["k", ""],
    ["k", "  "],
    ["k", " jev-2 "],
  ])
    out.push(ask("configuration", "V", key, model));
  const reasons = [
    "RESULT_UNKNOWN",
    "ACTION_PENDING",
    "JEV_AUTH_ERROR",
    "JEV_REQUEST_REJECTED",
    "DECISION_INPUT_TOO_LARGE",
    "INVALID_QUESTIONS",
    "JEV_INVALID_RESPONSE",
    "JEV_INVALID_DECISION",
    "BATCH_PROVIDER_UNAVAILABLE",
  ];
  for (const reason of ["REJOIN_PENDING", "OTHER", "a", "A", "Ab", "A B"])
    for (let idle = 0; idle < 8; idle++)
      out.push(ask("reasons and pauses", "I", reason, String(idle)));
  for (const reason of [...reasons, "X".repeat(80), "X".repeat(81), "1A"])
    out.push(ask("reasons and pauses", "I", reason, "0"));
  return out;
}

/** JSON texts that are hard to write the same way, and angles. */
export function textAsks(l: Luck, count: number): Ask[] {
  const scalar = (): string =>
    l.pick([
      "null",
      "true",
      "-0",
      "0.0",
      "1E3",
      "1e21",
      "123456789012345678",
      "0.1e-6",
      "5e-324",
      String(l.between(-1e6, 1e6)),
      String(l.between(-1, 1) * 10 ** l.whole(-20, 25)),
      `"${l.pick(["", "é", "\\u00e9", "\\n\\t", "\\u0001", "\\/", "\\ud83d\\udc11", "\u007f", "\\u2028", "🐑"])}"`,
    ]);
  const value = (depth: number): string => {
    const space = l.pick(["", "", " ", "\n"]);
    if (depth === 0 || l.chance(0.3)) return space + scalar() + space;
    if (l.chance(0.4))
      return `[${l.list(0, 4, () => value(depth - 1)).join(",")}${space}]`;
    const key = () =>
      l.pick([
        "a",
        "b",
        "c",
        "10",
        "2",
        "07",
        "4294967295",
        "é",
        "\\u0061",
        "",
      ]);
    return `{${l.list(0, 5, () => `"${key()}"${space}:${value(depth - 1)}`).join(",")}}`;
  };
  const out = Array.from({ length: count }, () =>
    ask("JSON texts", "T", value(l.whole(1, 4)))
  );
  for (const wrong of ["", " ", "{} {}", "1,", "[1", "{a:1}", "[1,]", "nul"])
    out.push(ask("JSON texts, broken", "T", wrong));
  for (const odd of [
    `${"[".repeat(128)}1${"]".repeat(128)}`,
    `${"[".repeat(129)}1${"]".repeat(129)}`,
    '{"name":"\\ud83d","\\udc11 b":["x\\ud83dy"]}',
  ])
    out.push(ask("JSON texts, odd", "T", odd));
  const pairs = Array.from({ length: 20000 }, () => [
    l.between(-30, 30),
    l.between(-30, 30),
  ]);
  for (const [y, x] of [
    [0, 1],
    [0, -1],
    [1, 0],
    [-1, 0],
    [1, 1],
    [-3, 3],
    [1e-9, 5],
    [5, -1e-9],
  ])
    pairs.push([y!, x!]);
  for (let i = 0; i < pairs.length; i += 1000)
    out.push(ask("angles", "N", pairs.slice(i, i + 1000)));
  return out;
}

// ── Sessions ───────────────────────────────────────────────────────────────

const OUTCOMES = [
  "target_dead",
  "ward_attacker_changed",
  "shield_gap_reconsider",
  "shield_gap_reconsider",
  "bow_interrupted_by_melee",
  "shield_spacing_observed",
  "shield_spacing_observed",
  "threat_watch_complete",
  "threat_response_complete",
  "threat_watch_interrupted",
  "consumed",
  "escort_intent_accepted",
  "escort_distance_reached",
  "regroup_distance_reached",
  "escort_interrupted_by_attack",
  "search_interrupted_by_threat",
  "ward_reacquired",
  "quarry_sighted",
  "quarry_in_reach",
  "search_point_reached",
  "blocked",
];
const REASONS = [
  "DEFENSE_ATTACKER_NOT_VISIBLE",
  "DEFENSE_PLAYER_NOT_RECENTLY_SEEN",
  "DEFENSE_PLAYER_OCCLUDED",
  "HUNT_TARGET_NOT_VISIBLE",
  "BOW_AIM_LOST",
  "NO_PATH",
  "PRECONDITION_FAILED",
];

function snapshot(l: Luck, view: AgentObservation): unknown {
  const tick = view.tick;
  const state = mostly(l, 0.78, "completed", ["failed", "cancelled"]);
  const counted = some(
    l,
    {
      strikes: () => l.pick([0, 1, 3, "2", null, true, "x", {}]),
      shots_released: () => l.pick([0, 1]),
      distance_moved: () => l.pick([0, 0.1, 0.2, 4]),
      observed_target_damage: () => l.pick([0, 6.5]),
      visibility_reacquisitions: () => 1,
      threat_triggers: () => l.whole(0, 2),
      defensive_steps: () => l.whole(0, 4),
      defensive_blocked: () => l.pick([true, false, 1]),
      escape_completed: () => l.pick([true, false]),
      shield_raised_ticks: () => l.pick([0, 12]),
      shield_hold_ticks: () => l.pick([0, 4, 5, 20]),
      observed_separation_gain: () => l.pick([0.9, 1, 2, "2"]),
      started_tick: () => l.pick([tick, "soon"]),
      completed_tick: () => tick + l.pick([1, 3, 0]),
      outcome: () => (l.chance(0.95) ? l.pick(OUTCOMES) : 5),
      shield_gap: () =>
        l.chance(0.9)
          ? some(
              l,
              {
                source_id: () => l.pick(["foe", "wolf-2", 5]),
                observed_tick: () => tick + l.pick([0, 0, 1, -1]),
                separation_gain: () => l.pick([1, 1.5, 0.5]),
                distance: () => l.pick([3, 3.1, 7, 7]),
                shield_raised_ticks: () => l.pick([5, 5, 0]),
              },
              0.96
            )
          : null,
    },
    0.6
  );
  return {
    identity: "i",
    generation: "g",
    lifecycle: "alive",
    player_name: null,
    display_name: null,
    entity_id: ME,
    ...(l.chance(0.9) && view.self.position
      ? {
          position: {
            ...view.self.position,
            x: view.self.position.x + l.pick([0, 0, 0.04, 0.3]),
          },
        }
      : {}),
    action: l.chance(0.98)
      ? {
          action_id: l.chance(0.98) ? "ACTION_ID" : "another",
          action: "behavior",
          state: mostly(l, 0.98, state, ["running", "queued"]),
          reason: state === "completed" ? null : l.pick([...REASONS, null]),
          elapsed_ticks: l.whole(0, 70),
          evidence: counted,
        }
      : null,
  };
}

const FAULTS = [
  "JEV_TIMEOUT",
  "JEV_TRANSPORT_ERROR",
  "JEV_RATE_LIMITED",
  "JEV_OVERLOADED",
  "JEV_UNAVAILABLE",
  "JEV_CAPACITY",
  "JEV_STALE",
  "JEV_SUPERSEDED",
  "INVALID_DECISION",
  "JEV_AUTH_ERROR",
  "MODEL_CALL_LIMIT",
  "something else",
];
const TRANSIENT = [
  "PACK_TASK_TIMEOUT",
  "OBSERVATION_TIMEOUT",
  "PACK_DISCONNECTED",
  "PACK_NOT_CONNECTED",
  "WORLD_UNAVAILABLE",
  "BRIDGE_BACKPRESSURE",
  "OTHER_CODE",
  "no code",
];

type JobView = AgentObservation & {
  [job in "hunt" | "protect"]?: { registration?: string } | undefined;
};

/** An observation in the same session, some ticks later. */
function later(l: Luck, view: JobView, by: number): AgentObservation {
  const next: JobView = l.chance(0.7)
    ? mutated(l, view)
    : randomView(l, view.hunt ? "hunt" : "protect");
  next.tick = view.tick + by;
  next.generation = "g";
  next.self.lifecycle = l.chance(0.98) ? "alive" : "dead";
  const job = view.hunt ? "hunt" : "protect";
  if (!next[job]) (next as unknown as Json)[job] = view[job];
  if (l.chance(0.9)) next[job]!.registration = "reg";
  return next;
}

function session(l: Luck): SessionScript {
  const job = l.chance(0.6) ? "protect" : "hunt";
  const first: JobView = randomView(l, job);
  if (!first[job]) return session(l);
  let view = later(l, first, 0);
  const steps: Step[] = [];
  const seeing = (v: AgentObservation): Try[] => {
    const tries: Try[] = [];
    while (tries.length < 3 && l.chance(0.12)) {
      const took = l.pick([3, 40, 6000]);
      tries.push(
        l.chance(0.3)
          ? { took, timeout: true }
          : l.chance(0.05)
            ? { took, abort: true }
            : { took, error: l.pick(TRANSIENT) }
      );
    }
    tries.push({ took: l.pick([1, 12.5, 50]), view: v });
    // More than any goal asks for, in case that the last one is refused.
    while (tries.length < 5) tries.push({ took: 1, view: v });
    return tries;
  };
  const kinds = [
    ...Array<string>(8).fill("act"),
    ...Array<string>(6).fill("decide"),
    "selected",
    "sight",
    "expired",
    "discard",
    "forgive",
    "forgive",
    "report",
    "sleep",
    "move",
    "stop",
    "failed",
  ];
  for (let i = l.whole(3, 14); i > 0; i--) {
    steps.push({
      do: "observe",
      profile: l.pick(["combat", "escort"]),
      generation: l.chance(0.98) ? "g" : "other",
      tries: seeing(view),
    });
    steps.push({ do: "plan" });
    for (let k = l.whole(1, 3); k > 0; k--) {
      const kind = l.pick(kinds);
      const took = l.pick([0, 5, 80.25, 400, 1600]);
      if (kind === "act" || kind === "move" || kind === "stop")
        steps.push({
          do: "act",
          took,
          choice: l.whole(0, 40),
          ...(l.chance(0.02) ? { throw: true } : {}),
          ...(kind === "act" ? {} : { action: kind as "move" }),
          snapshot: snapshot(l, view) as never,
        });
      else if (kind === "decide")
        steps.push({
          do: kind,
          took,
          ...(l.chance(0.02) ? { abort: true } : {}),
          ...(l.chance(0.25)
            ? { error: l.pick(FAULTS) }
            : l.chance(0.5)
              ? { fit: l.whole(0, 60), reassess: l.chance(0.3) }
              : { batch: randomBatch(l) as never }),
        });
      else
        steps.push({
          do: kind,
          choice: l.whole(0, 40),
          reason:
            kind === "failed"
              ? l.pick([
                  "ACTION_LIMIT",
                  "CONTROL_LIMIT",
                  "MODEL_CALL_LIMIT",
                  "X",
                ])
              : l.pick(REASONS),
          phase: l.pick([
            "watch",
            "escort",
            "search",
            "impaired",
            "engage",
            "revalidating",
            "waiting_for_landing",
          ]),
          ms: l.pick([10, 700, 2600]),
        });
    }
    if (l.chance(0.01)) steps.push({ do: "abort" });
    view = later(l, view, l.whole(1, 30));
  }
  steps.push({ do: l.chance(0.5) ? "ended" : "failed", reason: "X" });
  return {
    goal: randomGoal(l, job),
    wall: NOW,
    mono: l.pick([0, 5000.125]),
    max_actions: l.pick([1000, 1000, 3]),
    expires_at: NOW + l.pick([60000, 300000, 300000, 2000]),
    steps,
  };
}

/** A guardian that holds its shield, or fights behind it, and gains some distance: what follows on
 * that is short, so other sessions rarely see it. */
function shieldSession(l: Luck): SessionScript {
  const me = { x: 0, y: 64, z: 0 };
  let tick = 1000;
  const seen = (apart: number): AgentObservation => {
    const v = randomView(l, "protect");
    if (!v.protection) return seen(apart);
    v.tick = tick;
    v.generation = l.chance(0.97) ? "g" : "g2";
    v.self = {
      ...v.self,
      position: me,
      lifecycle: "alive",
      entity_id: ME,
      agent_id: "agent-1",
    };
    v.camera.eye = { ...me, y: 65.62 };
    v.on_ground = true;
    v.inventory.shield_equipped = true;
    const p = v.protection;
    p.registration = l.chance(0.97) ? "reg" : "new";
    delete p.reason;
    const at = (entity_id: string, type: string, x: number, z: number) => ({
      entity_id,
      type,
      position: { ...me, x, z },
      distance: Math.hypot(x, z),
      bearing: 0,
    });
    v.visible = [
      at("ward", "player", 0, l.pick([2, 3, 9, 25])),
      ...(l.chance(0.93) ? [at("foe", "husk", apart, 0)] : []),
      ...(l.chance(0.3) ? [at("wolf-2", "wolf", 0, l.pick([-2, -9]))] : []),
    ];
    const hits = (attacker_id: string): CombatEvidence => ({
      event_id: `hit-${attacker_id}`,
      tick: tick - 2,
      expires_at: NOW + 1e6,
      victim_id: ME,
      attacker_id,
      cause: "entityAttack",
      damage: 3,
    });
    p.events = [hits("foe"), ...(l.chance(0.3) ? [hits("wolf-2")] : [])];
    p.incoming = {
      tick,
      complete: false,
      threats: l.chance(0.5)
        ? [
            {
              ...threat(l, tick),
              source_id: l.pick(["foe", "wolf-2"]),
              threatened_actor: "guardian",
              urgency: "high",
              expires_tick: tick + 4,
            },
          ]
        : [],
    };
    return v;
  };
  const steps: Step[] = [];
  const look = (v: AgentObservation) =>
    steps.push(
      {
        do: "observe",
        profile: "combat",
        generation: v.generation,
        tries: [{ took: 5, view: v }],
      },
      { do: "plan" }
    );
  for (let i = l.pick([2, 3, 3, 24]); i > 0; i--) {
    const v = seen(2);
    look(v);
    const native = l.chance(0.4);
    const elapsed = l.pick([0, 6, 20]);
    const receipt = {
      ...(snapshot(l, v) as Json),
      action: {
        action_id: "ACTION_ID",
        action: "behavior",
        state: l.chance(0.95) ? "completed" : "failed",
        reason: null,
        elapsed_ticks: elapsed,
        evidence: {
          strikes: 1,
          shield_hold_ticks: elapsed,
          shield_raised_ticks: l.pick([0, 9]),
          ...(l.chance(0.5) ? { completed_tick: tick + elapsed } : {}),
          outcome: native ? "shield_gap_reconsider" : "shield_spacing_observed",
          observed_separation_gain: l.pick([1, 2.5, 2.5, 0.9]),
          shield_gap: {
            source_id: l.pick(["foe", "foe", "wolf-2"]),
            observed_tick: tick + l.pick([0, 5, 5, -1]),
            separation_gain: l.pick([1, 1.5, 1.5, 0.5]),
            distance: l.pick([3.1, 5, 5, 3]),
            shield_raised_ticks: l.pick([9, 9, 0]),
          },
        },
      },
    };
    steps.push({
      do: "act",
      took: 50 * elapsed,
      choice: l.whole(0, 9),
      kind: native ? "engage" : "brace",
      snapshot: receipt as never,
    });
    tick += elapsed + l.pick([0, 1, 1, 2]) - l.pick([0, 0, 0, 3]);
    if (l.chance(0.1)) steps.push({ do: "sleep", ms: l.pick([1499, 1500]) });
    if (l.chance(0.05)) steps.push({ do: "discard", reason: "damage_changed" });
    for (let k = l.whole(1, 2); k > 0; k--) {
      look(seen(l.pick([2, 3, 3.01, 5, 5, 9])));
      if (l.chance(0.4))
        steps.push({ do: "decide", took: 80, fit: l.whole(0, 60) });
    }
    if (l.chance(0.8))
      steps.push({
        do: "act",
        took: 30,
        choice: l.whole(0, 40),
        kind: l.pick(["recover", "engage", "regroup", "guard", "escape"]),
        snapshot: snapshot(l, seen(2)) as never,
      });
    steps.push({ do: "forgive" });
    tick += 30;
  }
  steps.push({ do: "ended" });
  return {
    goal: {
      type: "protect",
      player_entity_id: "ward",
      ...some(l, {
        defensive_movement: () => true,
        max_chase_distance: () => 8,
      }),
    },
    wall: NOW,
    mono: 10,
    max_actions: 1000,
    expires_at: NOW + 1e6,
    steps,
  };
}

/** A service that cannot decide, or fails, again and again. */
function undecidedSession(l: Luck): SessionScript {
  const s = session(l);
  const look = s.steps.slice(0, 2);
  const again: Step[] = [];
  const reassess = l.chance(0.6);
  for (let i = 0; i < 4; i++)
    again.push(...look, {
      do: "decide",
      took: l.pick([10, 900]),
      ...(reassess
        ? { fit: l.whole(0, 60), reassess: true }
        : { error: l.pick(FAULTS) }),
    });
  return { ...s, expires_at: NOW + 1e6, steps: [...again, { do: "ended" }] };
}

export const sessionAsks = (l: Luck, count: number): Ask[] =>
  Array.from({ length: count }, (_, i) =>
    i % 3 === 0
      ? ask("sessions, after a shield hold", "X", shieldSession(l))
      : i % 3 === 1 && i % 2
        ? ask("sessions, undecided", "X", undecidedSession(l))
        : ask("sessions, random", "X", session(l))
  );

/** Fights of three sizes for `--part=speed`. */
export function speedScenes(): { name: string; goal: string; view: string }[] {
  const l = new Luck(7);
  const real = Date.now;
  Date.now = () => NOW;
  const small = promptFixture("melee");
  const hunt = huntPromptFixture("melee");
  Date.now = real;
  const big = structuredClone(small);
  big.self.health = 5;
  big.hunger = 8;
  big.inventory.shield_equipped = true;
  const [sword, bow] = big.inventory.slots as [ObservedItem, ObservedItem];
  big.inventory.slots = Array.from({ length: 36 }, (_, slot) => ({
    ...(slot < 6 ? sword : slot < 10 ? bow : item(l, slot)),
    slot,
    durability: 300 - slot,
    fingerprint: `item${slot}`,
  }));
  big.inventory.slots.push({
    slot: 40,
    type: "minecraft:arrow",
    count: 9,
    fingerprint: "arrows",
  });
  const enemy = big.visible[1]!;
  const hit = big.protection!.events[0]!;
  for (let i = 0; i < 20; i++) {
    const entity_id = `enemy${i}`;
    big.visible.push({
      ...enemy,
      entity_id,
      position: { x: 1 + (i % 5), y: 0, z: 2 + (i % 4) },
    });
    big.protection!.events.push({
      ...hit,
      event_id: `hit${i}`,
      attacker_id: entity_id,
    });
  }
  const guard = { type: "protect", player_entity_id: "ward" };
  return [
    { name: "one attacker", goal: guard, view: small },
    {
      name: "21 attackers, 37 items, with evasion",
      goal: { ...guard, defensive_movement: true },
      view: big,
    },
    {
      name: "one quarry",
      goal: { type: "hunt", players: ["Quarry"] },
      view: hunt,
    },
  ].map(({ name, goal, view }) => ({
    name,
    goal: JSON.stringify(goal),
    view: JSON.stringify(view),
  }));
}
