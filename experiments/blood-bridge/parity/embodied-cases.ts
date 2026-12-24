/** Random requests for `embodied.ts`. The same seed always makes the same ones. */
import { glanceProjection } from "../../../src/agent/protocol.js";
import { cameraBasis } from "../../../src/utils/render/first-person.js";
import type { Beat, PackedProgress, RunScript } from "./embodied-originals.js";
import {
  Luck,
  NAMES,
  PICTURES,
  PNG,
  SCENES,
  spoil,
  World,
} from "./embodied-world.js";

export interface Ask {
  group: string;
  op: string;
  args: string[];
}
type Json = Record<string, unknown>;
const NOW = 1_790_000_000_000;
const INTENTS = [
  "Follow Ann and Bo b through the door",
  "find ann",
  "Find Σοφός, then ÅSA and x-9. Build a hut",
  "Keep IŞIK company and warn everybody",
  "Collect oak and craft torches",
  "Me and Annabel",
  "Explore 🐑",
];

/** Texts that are nearly a picture. */
const NEARLY = [
  ...PICTURES,
  PICTURES[0]!.slice(1),
  `${PICTURES[0]!}====`,
  `${PICTURES[0]!}AAAA`,
  PICTURES[0]!.replace(/.{4}$/, "A==="),
  "A".repeat(700_004),
  "AAAA".repeat(20),
  // The shortest that has all its parts, and some that are shorter still.
  ...[14, 15, 16, 17].map((filler) => PNG(300, 300, filler)),
];

/** A plan as someone would give it, always a valid one. */
export function randomPlan(l: Luck): Json {
  const trait = () => l.pick([0, 0.1, 0.5, 0.75, 1]);
  const isRole = l.chance(0.35);
  const objective = isRole
    ? l.maybe(0.2, () => "intent")
    : l.maybe(0.7, () =>
        l.pick(["survive", "explore", "gather", "craft", "shelter", "intent"])
      );
  const needsIntent = isRole || objective === "intent";
  const intent =
    needsIntent || l.chance(0.4) ? { intent: l.pick(INTENTS) } : {};
  const follows =
    "intent" in intent && (objective === undefined || objective === "intent");
  const yes = () => l.chance(0.75);
  const flags = l.chance(0.4)
    ? {
        permissions: {
          ...(yes() ? { doors: yes() } : {}),
          ...(yes() ? { interact: yes() } : {}),
          ...(yes() ? { mining: yes() } : {}),
          ...(yes() ? { combat: yes() } : {}),
          ...(yes() ? { chat: yes() } : {}),
          ...(objective === "shelter"
            ? { building: true }
            : { building: yes() }),
        },
      }
    : {
        ...(yes() ? { allow_doors: yes() } : {}),
        ...(yes() ? { allow_interact: yes() } : {}),
        ...(yes() ? { allow_mining: yes() } : {}),
        ...(yes() ? { self_defense: yes() } : {}),
        ...(yes() ? { cooperate: yes() } : {}),
        ...(objective === "shelter" || yes() ? { allow_building: true } : {}),
      };
  return {
    ...(isRole ? { mode: "role" } : l.chance(0.3) ? { mode: "task" } : {}),
    ...(objective === undefined ? {} : { objective }),
    ...intent,
    ...(l.chance(0.4) ? { vision: "auto" } : {}),
    ...(follows && l.chance(0.4)
      ? { players: l.pick([["Ann"], ["ann", "BO B"], ["ÅSA", "x-9", "Ann"]]) }
      : {}),
    ...flags,
    ...(l.chance(0.5)
      ? { recipe: l.pick(["oak_planks", "stick", "crafting_table", "torch"]) }
      : {}),
    ...(l.chance(0.5)
      ? {
          personality: {
            caution: trait(),
            persistence: trait(),
            sociability: trait(),
          },
        }
      : {}),
    ...(l.chance(0.6) ? { proactive_reposition: true } : {}),
  };
}

/** What a run may spend. */
function limits(l: Luck): Json {
  return {
    max_actions: l.pick([2, 8, 60, 200, 1000]),
    max_model_calls: l.pick([0, 2, 40, 200, 200, 1000]),
    duration_ms: l.pick([
      l.whole(100, 3000),
      l.whole(3000, 12000),
      l.whole(12000, 45000),
    ]),
  };
}

function runs(l: Luck, count: number): Ask[] {
  return Array.from({ length: count }, (): Ask => {
    const plan = { ...randomPlan(l), ...limits(l) };
    const objective = (plan as Json)["objective"];
    const fits =
      objective === "shelter"
        ? "shelter"
        : objective === "craft"
          ? "workshop"
          : objective === "gather"
            ? "oak"
            : undefined;
    const scene = fits && l.chance(0.8) ? fits : l.pick(SCENES);
    if ((scene === "village" || scene === "door") && l.chance(0.8)) {
      delete (plan as Json)["permissions"];
      Object.assign(plan, {
        allow_doors: true,
        allow_interact: true,
        ...(objective === "shelter" ? { allow_building: true } : {}),
      });
    }
    if (scene === "trek" && l.chance(0.8)) {
      Object.assign(plan, { intent: "Follow Ann", max_actions: 60 });
      if ((plan as Json)["objective"] !== "intent")
        delete (plan as Json)["objective"];
    }
    if (scene === "site") {
      for (const name of Object.keys(plan)) delete (plan as Json)[name];
      Object.assign(plan, {
        ...(l.chance(0.7)
          ? { objective: "intent", intent: "Build a hut" }
          : { objective: "shelter", mode: "task" }),
        permissions: { building: true, combat: l.chance(0.8) },
        max_actions: 60,
        max_model_calls: 200,
        duration_ms: 60000,
      });
    }
    if (scene === "pincer") Object.assign(plan, { proactive_reposition: true });
    if (scene === "duel")
      Object.assign(plan, { proactive_reposition: true, max_actions: 60 });
    if (scene !== "site" && l.chance(0.3))
      (plan as Json)["duration_ms"] = l.whole(100, 900);
    const calls: RunScript["calls"] = [];
    if (l.chance(0.2)) calls.push({ at: l.span(0, 20000), what: "stop" });
    for (let at = l.span(0, 9000); l.chance(0.4) && calls.length < 9;) {
      calls.push({ at, what: "pause" });
      if (l.chance(0.9))
        calls.push({ at: at + l.span(0, 1500), what: "resume" });
      at += l.span(1500, 9000);
    }
    const script: RunScript = {
      seed: l.whole(1, 1e9),
      scene,
      plan,
      hasStore: l.chance(0.8),
      hasGate: calls.some((c) => c.what === "pause") || l.chance(0.8),
      isStill: l.chance(0.3),
      canGlance: l.chance(0.9),
      calls,
      look: l.pick([
        [20, 60],
        [40, 160],
        [100, 500],
        [1300, 1700],
      ]),
      think: l.pick([
        [60, 200],
        [150, 450],
        [300, 1100],
      ]),
      spoils: l.pick([0, 0, 0, 0.002, 0.02, 0.06]),
      refuses: l.pick([0, 0, 0.02, 0.15]),
    };
    if (scene === "site")
      Object.assign(script, {
        look: [20, 60],
        think: [60, 200],
        spoils: 0,
        refuses: 0,
      });
    if (l.chance(0.3)) script.file = memoryFile(l);
    return { group: "runs", op: "W", args: [JSON.stringify(script)] };
  });
}

const SKILLS = [
  "follow_group",
  "search_players",
  "inspect_left",
  "inspect_right",
  "detour",
  "advance",
  "open_door",
  "interact",
  "scan_left",
  "scan_right",
  "sweep_left",
  "check_rear",
  "check_flank",
  "peek_left",
  "peek_right",
  "step_aside",
  "finish_peek",
  "craft_stick",
  "shelter",
  "prepare_shelter",
  "eat",
  "listen",
  "request_oak",
  "warn_group",
];

function randomMemory(l: Luck): Json {
  const at = () => NOW - l.pick([100, 4000, 29999, 30000, 59999, 60001, 9e6]);
  return {
    version: 1,
    episodes: Array.from({ length: l.whole(0, 16) }, () => ({
      at: at(),
      skill: l.pick(SKILLS),
      result: l.pick(["completed", "completed", "failed", "unknown"]),
    })),
    sightings: Array.from({ length: l.whole(0, 12) }, () => ({
      at: at(),
      block: l.pick(["minecraft:oak_log", "minecraft:lava", "x"]),
      yaw: l.tenth(-60, 60),
      distance: l.tenth(0, 9),
    })),
    ...(l.chance(0.8)
      ? {
          people: Array.from({ length: l.whole(0, 12) }, (_, i) => ({
            name: l.pick([...NAMES, `P${i}`]),
            at: at(),
            yaw: l.tenth(-180, 180),
            distance: l.tenth(0, 20),
          })),
        }
      : {}),
    conversations: Array.from({ length: l.whole(0, 8) }, () => ({
      at: at(),
      from: l.pick(NAMES),
      message: l.pick(["Please scout for oak.", 'a "b" \\ 🐑']),
    })),
    experience: SKILLS.slice(0, l.whole(0, 24)).map((skill) => ({
      skill,
      completed: l.whole(0, 9),
      failed: l.whole(0, 9),
    })),
  };
}
function memoryFile(l: Luck): string {
  const m = randomMemory(l);
  if (l.chance(0.1)) return l.pick(["", "{", "null", "!", "[]", "\ufeff{}"]);
  if (l.chance(0.1)) return JSON.stringify(spoil(l, m));
  const episodes = m["episodes"] as { result: string }[];
  if (l.chance(0.9))
    for (const e of episodes) if (e.result === "unknown") e.result = "failed";
  return JSON.stringify(m, undefined, l.pick([0, 0, 2]));
}

function randomSocial(l: Luck): Json {
  return {
    scans: l.whole(0, 7),
    ...(l.chance(0.3)
      ? { group: l.pick([["Ann"], ["Ann", "ÅSA"], ["x-9"]]) }
      : {}),
    ...(l.chance(0.4)
      ? {
          bearing: {
            name: l.pick(NAMES),
            yaw: l.pick([l.tenth(-180, 180), 12, -12, 11.9]),
            at: NOW - l.pick([10, 4999, 5000]),
          },
        }
      : {}),
    ...(l.chance(0.4)
      ? {
          idle: {
            since: NOW - l.pick([10, 4999, 5000]),
            side: l.pick([-1, 1]),
          },
        }
      : {}),
    ...(l.chance(0.3) ? { inspectedFooting: l.chance(0.8) } : {}),
    ...(l.chance(0.3) ? { stalled: l.chance(0.8) } : {}),
    ...(l.chance(0.2) ? { detour: l.pick([-1, 1]) } : {}),
    ...(l.chance(0.2) ? { returnYaw: l.pick([-55, 55]) } : {}),
  };
}
function randomProgress(l: Luck, builds: boolean): PackedProgress {
  return {
    social: randomSocial(l) as unknown as PackedProgress["social"],
    building: builds ? l.whole(0, 16) : l.chance(0.05) ? 16 : 0,
    lastChat: l.pick([0, NOW - 5000, NOW - 4999, NOW - 20000, NOW - 12500]),
    answered: l.pick([0, 0, 5, 30]),
    lastWarning: l.pick([0, NOW - 59999, NOW - 60000]),
    failed: l.whole(0, 2),
    failures: l.chance(0.5) ? [[l.pick(SKILLS), l.whole(1, 3)]] : [],
    retryAfterAlternative: l.maybe(0.3, () =>
      l.pick([
        ...SKILLS,
        "craft_oak_planks",
        "sweep_right",
        "free_hand",
        "aim_interaction",
        "interact",
        "open_door",
      ])
    ),
    scans: l.pick([
      [],
      ["scan_left"],
      ["scan_left", "scan_right"],
      ["scan_right", "scan_left"],
      ["scan_left", "scan_left"],
    ]),
    peek: l.maybe(0.15, () => ({
      returnYaw: l.pick([90, -90, 125, -125]),
      attempted: l.chance(0.4),
    })),
    sweep: l.maybe(0.2, () => ({
      yaw: l.pick([-90, 90]),
      next: l.pick(["check_rear", "check_flank"] as const),
    })),
    checkedSides: l.pick([[], ["peek_left"], ["peek_left", "peek_right"]]),
  };
}

/** A view after a few random commands. `spoils` says how often something in it makes less sense. */
function randomView(l: Luck, spoils = 0.3): Json {
  const world = new World(l, l.pick(SCENES), l.pick(["Me", "Me", "ann"]));
  for (let i = l.whole(0, 3); i > 0; i--)
    world.act("look", { yaw: l.tenth(-60, 60), pitch: l.tenth(-30, 30) });
  const view = world.look();
  view["lifecycle"] = "alive";
  return l.chance(spoils) ? tweak(l, view) : view;
}

/** Mobs right at the edge of a rule, before and after a strike. */
function strikes(l: Luck, count: number): Ask[] {
  return Array.from({ length: count }, (_, i): Ask => {
    const isPair = i % 2 === 1;
    // The first one always has no pitch, which nothing else is sure to bring.
    const mob = (yaw: number): Json => ({
      type: l.pick(["zombie", "zombie", "zombie", "husk"]),
      distance: l.pick([2.95, 3, 3.05, 3.2, 3.45, 3.5, 3.55, 4.5]),
      yaw,
      ...(i === 0 ? {} : { pitch: l.pick([0, 12, -12, 12.5, -12.5]) }),
    });
    const left = l.pick([-10, -10, -30, 5]);
    const view = {
      name: "Me",
      lifecycle: "alive",
      health: l.pick([20, 20, 14, 13.9, 6.1]),
      pitch: 0,
      on_ground: true,
      action: null,
      crosshair: null,
      crosshair_entity: isPair
        ? null
        : {
            type: "zombie",
            distance: i === 0 ? 3.2 : l.pick([2.95, 3, 3.05, 3.5, 3.55]),
            in_reach: i !== 0 && l.chance(0.1),
          },
      blocks: [],
      visible: isPair
        ? [mob(left), mob(left + l.pick([19.9, 20, 20.5]))]
        : [
            {
              ...mob(l.pick([0, 8, -8, 8.5])),
              ...(i === 0 ? { distance: 3.2, yaw: 0, type: "zombie" } : {}),
            },
          ],
      events: [],
      cursor: 0,
      inventory: { selected_slot: 0, slots: [] },
    };
    const beats: Beat[] = [
      { do: "observe", view },
      ...(l.chance(0.8) || i === 0
        ? [
            {
              do: "completed",
              skill: "defend",
              command: { tool: "attack", args: { if_mob: "zombie" } },
            } as const,
          ]
        : []),
      { do: "observe", view },
      { do: "next", view },
      { do: "recheck", view },
    ];
    return { group: "defense", op: "D", args: ["true", JSON.stringify(beats)] };
  });
}

const NUMBERS: Record<string, number[]> = {
  distance: [0.5, 1.25, 1.3, 1.59, 2, 2.5, 3, 3.5, 4, 4.5, 6, 8, 9, 9.1],
  yaw: [-180, -40, -25, -15, -10, -1, 0, 1, 6, 8, 10, 12, 15, 20, 25, 30, 180],
  pitch: [-90, -25, -8, 0, 12, 17, 25, 25.1, 28, 30, 45, 47, 50, 52, 70, 90],
  step_height: [-1, -0.6, -0.1, 0, 0.1, 0.6, 0.61, 1],
  health: [0, 3, 4, 6, 7, 13, 14, 20],
  hunger: [0, 17, 18, 20],
  panel_turn: [-90, -15, -1, 0, 0.9, 1, 15, 16],
  panel_clearance: [0, 0.29, 0.3, 1],
  push_yaw: [-180, -135, 0, 45, 180],
  amount: [-1, 0, 1],
  count: [0, 1, 7, 8, 64],
  slot: [0, 1, 8, 9, 35],
};
/** Moves numbers to where a rule changes, and never makes the view one that is refused. */
function tweak<T>(l: Luck, value: T): T {
  if (Array.isArray(value)) return value.map((v: unknown) => tweak(l, v)) as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, v]: [string, unknown]) => [
      name,
      typeof v === "number" && NUMBERS[name] && l.chance(0.15)
        ? l.pick(NUMBERS[name])
        : typeof v === "boolean" && l.chance(0.08)
          ? !v
          : tweak(l, v),
    ])
  ) as T;
}

/** A view in which every number stands where some rule changes, or right beside it. */
function edgeView(l: Luck): Json {
  const near = (...edges: number[]) =>
    l.pick(edges) + l.pick([0, 0, 0, 0.01, -0.01, 0.4, -0.4]);
  const side = (...edges: number[]) => l.pick([0, 0, 1, -1]) * near(...edges);
  const some = <T>(p: number, make: () => T): T[] =>
    l.chance(p) ? [make()] : [];
  const door = (): Json => ({
    block: l.pick([
      "minecraft:oak_door",
      "minecraft:oak_door",
      "minecraft:iron_door",
      "minecraft:fence_gate",
    ]),
    face: l.pick(["North", "West", "Up"]),
    distance: Math.max(0, near(0.9, 2, 2.5, 3, 4)),
    yaw: side(1, 15, 20, 25, 40),
    pitch: side(1, 9),
    ...(l.chance(0.6) ? { open: l.chance(0.3) } : {}),
    ...(l.chance(0.8) ? { panel_clearance: Math.max(0, near(0.3, 0.8)) } : {}),
    ...(l.chance(0.8) ? { panel_turn: side(0.5, 1, 15) } : {}),
  });
  const pitch =
    l.pick([0, 12, 15, 20, 25, 26, 28, 30, 40, 45, 50, 52, -54, 60, 70]) +
    l.pick([0, 0, 0.1, -0.1, 2, -2, 2.05, 4, -4, 4.05]);
  // On good ground nothing else keeps the player from following the others.
  const isGood = l.chance(0.4);
  const floor = (): Json => ({
    block: isGood
      ? "minecraft:stone"
      : l.pick(["minecraft:stone", "minecraft:stone", "minecraft:lava"]),
    face: isGood ? "Up" : l.pick(["Up", "Up", "Up", "North", "Down"]),
    ...(l.chance(0.95)
      ? { step_height: l.pick([0, 0.6, 0.61, -0.6, -0.61, -1, -1.01]) }
      : {}),
    distance: Math.max(0, near(1.6, 2, 3.5, 4, 5)),
    yaw: side(10, 15, 20, 25, 30),
    pitch: side(1, 20 - pitch),
  });
  const body = (type: string, name?: string): Json => ({
    type,
    ...(name === undefined ? {} : { name }),
    distance: near(2.5, 3, 3.5, 4, 4.5, 6, 8, 9),
    yaw: side(6, 8, 10, 15, 16, 18, 20, 25, 30, 50),
    ...(l.chance(0.9) ? { pitch: side(4, 12) } : {}),
  });
  return {
    name: "Me",
    lifecycle: "alive",
    health: l.pick([20, 14, 13, 7, 6, 4, 3]),
    hunger: l.pick([20, 18, 17]),
    pitch,
    on_ground: l.chance(0.95),
    level_walk_ahead: l.chance(0.4),
    visible_floor_ahead: l.chance(0.7) ? ["minecraft:stone"] : [],
    action: null,
    crosshair: l.pick<() => Json | null>([
      () => null,
      () => ({
        ...floor(),
        face: "Up",
        step_height: l.pick([0, 0.1, 0.11, -0.1]),
        distance: near(1.25, 2.5, 3.5),
        in_range: true,
      }),
      () => ({ ...door(), in_range: l.chance(0.9) }),
      () => ({ ...floor(), distance: near(1.25, 3.5), in_range: true }),
      () => ({
        ...floor(),
        block: l.pick(["minecraft:oak_planks", "minecraft:grass_block"]),
        in_range: l.chance(0.9),
      }),
    ])(),
    crosshair_entity: l.chance(0.8)
      ? null
      : {
          type: l.pick(["player", "zombie", "item", "cow"]),
          distance: near(3, 3.5),
          in_reach: l.chance(0.5),
        },
    blocks: [
      ...some(0.5, door),
      ...some(0.2, door),
      ...some(0.9, floor),
      ...some(0.5, floor),
      ...some(0.3, () => ({ ...floor(), block: "minecraft:oak_log" })),
    ],
    visible: [
      ...(l.chance(0.04)
        ? Array.from({ length: 10 }, (_, i) => body("player", `P${i}`))
        : []),
      ...some(0.6, () => body("player", "Ann")),
      ...some(0.3, () => body("player", "ÅSA")),
      ...some(0.25, () => body(l.pick(["zombie", "creeper", "cow", "item"]))),
    ],
    events: some(0.2, () => ({
      id: l.pick([5, 6, 31]),
      kind: "chat",
      from: l.pick(["Ann", "Me"]),
      message: l.pick([
        "Can someone in my group call out?",
        "Please scout for oak.",
        "I see oak near me.",
      ]),
    })),
    cursor: 31,
    inventory: {
      selected_slot: l.pick([0, 8]),
      slots: [
        {
          slot: 0,
          type: l.pick(["minecraft:oak_planks", "minecraft:bread"]),
          count: l.pick([1, 2, 3, 4, 7, 8]),
        },
        ...some(0.3, () => ({
          slot: 9,
          type: "minecraft:oak_planks",
          count: l.pick([7, 8, 9]),
        })),
        ...some(0.3, () => ({ slot: 3, type: "minecraft:oak_log", count: 1 })),
        ...some(0.3, () => ({ slot: 4, type: "minecraft:coal", count: 1 })),
        ...some(0.3, () => ({ slot: 5, type: "minecraft:stick", count: 1 })),
      ],
    },
  };
}

function scenes(l: Luck, count: number): Ask[] {
  return Array.from({ length: count }, (): Ask => {
    const plan = randomPlan(l);
    return {
      group: "choices",
      op: "C",
      args: [
        JSON.stringify(plan),
        JSON.stringify(l.chance(0.6) ? edgeView(l) : randomView(l, 0.6)),
        JSON.stringify(randomProgress(l, l.chance(0.15))),
        JSON.stringify({ people: [], ...randomMemory(l) }),
        `${NOW}`,
        `${l.chance(0.8)}`,
      ],
    };
  });
}

const REFLEXES = [
  "defend",
  "counter",
  "retreat_counter",
  "ready_sword",
  "face_threat",
  "follow_threat",
  "recover_view",
  "brace",
  "search_threat",
  "check_position",
  "reposition",
  "turn_away",
  "check_retreat",
  "check_footing",
  "retreat",
  "look_back",
  "advance",
];
/** A fight in which the state is also led to where a real one rarely gets. */
function fights(l: Luck, count: number): Ask[] {
  return Array.from({ length: count }, (): Ask => {
    const world = new World(l, l.pick(["fight", "ambush", "mixed"]));
    const beats: Beat[] = [];
    let last = l.pick(REFLEXES);
    // There are only three ways out, and nobody looks for a fourth.
    let ways = 0;
    // Some are about getting away: no mob is near, and one step follows another.
    const escape = l.maybe(0.5, () =>
      l.pick([
        [
          "turn_away",
          "retreat",
          "retreat",
          "check_footing",
          "check_retreat",
          "look_back",
        ],
        ["check_position", "reposition", "look_back"],
      ])
    );
    for (let i = l.whole(3, 14); i > 0; i--) {
      const view = l.chance(0.2)
        ? edgeView(l)
        : l.chance(0.4)
          ? tweak(l, world.look())
          : world.look();
      if (l.chance(0.15))
        for (const e of view["visible"] as Json[]) delete e["pitch"];
      if (escape) {
        const near = view["visible"] as { distance: number }[];
        if (l.chance(0.8)) view["visible"] = near.filter((e) => e.distance > 5);
        if (l.chance(0.8)) view["crosshair_entity"] = null;
        if (l.chance(0.5)) view["pitch"] = l.pick([12, 29.9, 30, 30.5, 50]);
        if (l.chance(0.6)) view["on_ground"] = l.chance(0.8);
      }
      beats.push({ do: "observe", view });
      if (l.chance(0.3)) beats.push({ do: "landing", view });
      if (l.chance(0.3)) beats.push({ do: "recheck", view });
      beats.push({
        do: "next",
        view,
        ...(l.chance(0.2) ? { ready: false } : {}),
        ...(l.chance(0.1) ? { room: false } : {}),
      });
      if (l.chance(0.7)) last = l.pick(escape ?? REFLEXES);
      if (last === "check_retreat" && ++ways > 2) last = "look_back";
      if (l.chance(0.1)) beats.push({ do: "failed", skill: last });
      else if (l.chance(0.8)) {
        if (last === "turn_away") ways = 0;
        beats.push({
          do: "completed",
          skill: last,
          command:
            last === "defend"
              ? {
                  tool: "attack",
                  args: { if_mob: l.pick(["zombie", "skeleton"]) },
                }
              : {
                  tool: "look",
                  args: { yaw: l.pick([90, -90, 170]), pitch: 5 },
                },
        });
      }
      if (l.chance(0.5))
        world.act("look", { yaw: l.tenth(-40, 40), pitch: l.tenth(-30, 30) });
    }
    return {
      group: "defense",
      op: "D",
      args: [`${l.chance(0.7)}`, JSON.stringify(beats)],
    };
  });
}

function roles(l: Luck, count: number): Ask[] {
  return Array.from({ length: count }, (): Ask => {
    const plan = {
      ...randomPlan(l),
      mode: "role",
      objective: "intent",
      intent: l.pick(INTENTS),
    };
    const world = new World(l, l.chance(0.3) ? "door" : l.pick(SCENES));
    const beats: Beat[] = [];
    let now = NOW;
    let before = world.look();
    for (let i = l.whole(3, 12); i > 0; i--) {
      const view = l.chance(0.3)
        ? edgeView(l)
        : l.chance(0.3)
          ? tweak(l, world.look())
          : world.look();
      now += l.pick([50, 400, 3000, 5000, 10000]);
      beats.push({ do: "observe", view });
      if (l.chance(0.5)) beats.push({ do: "changed", before, after: view });
      if (l.chance(0.4))
        beats.push({
          do: "select",
          skill: l.pick([
            "follow_group",
            "advance",
            "listen",
            "request_plan",
            "request_plan",
            "open_door",
            "craft_stick",
            "search_players",
          ]),
          view,
          now,
          ...(l.chance(0.3) ? { passage: true } : {}),
        });
      beats.push({
        do: "next",
        view,
        now: now + l.pick([0, 0, 5000, 10001]),
        ...(l.chance(0.7)
          ? { social: randomSocial(l) as unknown as PackedProgress["social"] }
          : {}),
        ...(l.chance(0.3)
          ? {
              offers: [
                l.pick(["listen", "advance", "follow_group", "return_route"]),
                l.pick(["search_players", "check_route", "eat", "detour"]),
              ],
            }
          : {}),
      });
      if (l.chance(0.6))
        beats.push({
          do: "performed",
          local: l.chance(0.5),
          skill: l.pick(["follow_group", "open_door", "advance"]),
          success: l.chance(0.7),
        });
      if (l.chance(0.05))
        beats.push({ do: "invalidate", reason: l.pick(["resume", "defense"]) });
      before = view;
      if (l.chance(0.4))
        world.act("move", { forward: 1, gait: "walk", duration_ms: 350 });
    }
    return {
      group: "roles",
      op: "R",
      args: [JSON.stringify(plan), JSON.stringify(beats)],
    };
  });
}

function randomCommand(l: Luck): Json {
  return l.pick<() => Json>([
    () => ({
      tool: "look",
      args: { yaw: l.tenth(-180, 180), pitch: l.tenth(-30, 60) },
    }),
    () => ({
      tool: "move",
      args: { forward: 1, gait: "walk", duration_ms: 350 },
    }),
    () => ({ tool: "wait", args: { after: 3, duration_ms: 400 } }),
    () => ({ tool: "jump" }),
    () => ({ tool: "equip", args: { slot: l.whole(0, 9) } }),
    () => ({ tool: "craft", args: { recipe: "oak_planks" } }),
    () => ({ tool: "place" }),
    () => ({ tool: "mine" }),
    () => ({ tool: "use" }),
    () => ({ tool: "attack", args: { if_mob: "zombie" } }),
    () => ({ tool: "interact", args: { if_block: "minecraft:lever" } }),
    () => ({ tool: "block", args: { duration_ms: 550 } }),
    () => ({ tool: "chat", args: { message: "hi" } }),
  ])();
}

function outcomes(l: Luck, count: number): Ask[] {
  return Array.from({ length: count }, (): Ask => {
    const world = new World(l, l.pick(SCENES));
    const before = l.chance(0.3) ? edgeView(l) : world.look();
    const command = randomCommand(l);
    if (l.chance(0.7))
      world.act(command["tool"] as string, {
        ...(command["args"] as Json | undefined),
      });
    const after = l.chance(0.15) ? before : world.look();
    if (l.chance(0.5)) after["inventory"] = before["inventory"];
    return {
      group: "outcomes",
      op: "O",
      args: [
        JSON.stringify(randomPlan(l)),
        JSON.stringify(before),
        JSON.stringify(after),
        JSON.stringify(randomProgress(l, l.chance(0.2))),
        l.chance(0.3) ? "follow_group" : l.pick(SKILLS),
        JSON.stringify(command),
        `${NOW}`,
        `${l.chance(0.7)}`,
        l.chance(0.5)
          ? JSON.stringify(l.pick([["Ann"], ["Ann", "ÅSA"], []]))
          : "",
      ],
    };
  });
}

function memories(l: Luck, count: number): Ask[] {
  return Array.from({ length: count }, (): Ask => {
    const file = l.chance(0.7) ? memoryFile(l).replace(/^!$/, "") : "";
    let now = NOW;
    const world = new World(l, l.pick(SCENES));
    const steps = Array.from({ length: l.whole(0, 12) }, () => {
      now += l.pick([10, 900, 30000, 60000]);
      return l.chance(0.5)
        ? { now, view: l.chance(0.2) ? tweak(l, world.look()) : world.look() }
        : {
            now,
            skill: l.pick(SKILLS),
            result: l.pick(["completed", "failed", "unknown"]),
          };
    });
    return { group: "memory", op: "M", args: [file, JSON.stringify(steps)] };
  });
}

function replies(l: Luck, count: number): Ask[] {
  return Array.from({ length: count }, (): Ask => {
    const world = new World(l, l.pick(SCENES));
    const command = randomCommand(l);
    const kind = l.pick(["", "act", "act", "glance"]);
    let result: unknown =
      kind === "act"
        ? world.act(command["tool"] as string, {
            ...(command["args"] as Json | undefined),
            observe_after: true,
          })
        : { success: true, data: world.look() };
    if (kind === "glance")
      (result as Json)["images"] = [
        { mimeType: l.pick(["image/png", "image/jpeg"]), data: "AAAA" },
      ];
    if (l.chance(0.1))
      result = l.pick<Json>([
        { success: false, message: l.pick(["DEAD", "NO_TARGET", "x"]) },
        { success: false },
        { success: false, outcome: "unknown", message: "NO_TARGET" },
        { success: true, outcome: "unknown" },
        { success: true },
      ]);
    else
      for (let i = l.whole(0, 2); i > 0; i--)
        (result as Json)["data"] = spoil(l, (result as Json)["data"]);
    return {
      group: "answers of player tools",
      op: "F",
      args: [
        JSON.stringify(result),
        kind === "act" ? JSON.stringify(command) : kind,
      ],
    };
  });
}

function requests(l: Luck, count: number): Ask[] {
  const id = () =>
    l.pick([
      "agent_a1_b2",
      "agent_a_b",
      "agent__b",
      "agent_A_b",
      `agent_a_${"b".repeat(80)}`,
    ]);
  return Array.from({ length: count }, (): Ask => {
    const action = l.pick([
      "create",
      "create",
      "start",
      "start",
      "objective",
      "intent",
      "list",
      "status",
      "observe",
      "pause",
      "resume",
      "stop",
      "remove",
      "other",
    ]);
    const takesPlan = ["create", "start", "objective", "intent"].includes(
      action
    );
    let raw: Json = {
      action,
      ...(action === "create"
        ? { name: l.pick(["Bob", "a_b-9", "", "a b", "x".repeat(33)]) }
        : action === "list"
          ? {}
          : { agent_id: l.chance(0.8) ? "agent_a1_b2" : id() }),
      ...(takesPlan
        ? {
            ...randomPlan(l),
            ...(l.chance(0.4) ? limits(l) : {}),
            ...(l.chance(0.3)
              ? { request_id: l.pick(["r-1", "", "a.b"]) }
              : {}),
          }
        : {}),
    };
    if (action === "intent" && l.chance(0.7)) delete raw["objective"];
    if (l.chance(0.4))
      raw = {
        ...raw,
        ...l.pick<Json>([
          { intent: "  \u00a0spaces\ufeff  " },
          { intent: "x".repeat(l.pick([300, 301])) },
          { intent: "🐑".repeat(l.pick([300, 301])) },
          { intent: " " },
          { intent: "ı\ud800" },
          { objective: "intent" },
          { objective: "shelter", allow_building: true },
          { objective: "craft" },
          { players: ["Ann", "ANN"] },
          { players: ["ΣΑΣ", "σας"], intent: "x" },
          { players: ["İ", "i̇"], intent: "x" },
          { players: [" Ann "], intent: "x" },
          { players: [], intent: "x" },
          { players: ["a.b"], intent: "x" },
          { players: ["x".repeat(41)], intent: "x" },
          {
            players: Array.from({ length: 9 }, (_, i) => `p${i}`),
            intent: "x",
          },
          { permissions: { doors: true, flight: true } },
          { permissions: {}, cooperate: true },
          { personality: { curiosity: 1.01 } },
          { personality: { curiosity: -0, other: 1 } },
          { max_actions: l.pick([0, 1, 1000, 1001, 10800, 10801, 1.5]) },
          { max_model_calls: l.pick([-1, 0, 1000, 1001]) },
          { duration_ms: l.pick([99, 100, 1e6, 3600000, 3600001, 333, 334]) },
          { mode: "role" },
          { mode: null },
          { recipe: "cake" },
          { self_defense: "yes" },
          { surprise: 1 },
          { plan: {} },
          { agent_id: "agent_a_b" },
          { name: "Bob" },
        ]),
      };
    if (l.chance(0.1)) raw = spoil(l, raw) as Json;
    return { group: "arguments", op: "Q", args: [JSON.stringify(raw)] };
  });
}

function pauses(l: Luck, count: number): Ask[] {
  return Array.from({ length: count }, (): Ask => ({
    group: "pauses",
    op: "P",
    args: [
      Array.from({ length: l.whole(1, 14) }, () =>
        l.pick(Array.from("pppprrrrwwwwsf"))
      ).join(""),
    ],
  }));
}

const LETTERS = Array.from(
  "aAzZ09_- .,|'\"\\ßẞſKÅåıİiIσςΣʼnǅǆ𐐀𐐨ͅ🐑é\u0301\u200d\u00a0\ufeffᲀвВꙋᾳᾼ"
);
function names(l: Luck, count: number): Ask[] {
  const word = () =>
    Array.from({ length: l.whole(0, 5) }, () => l.pick(LETTERS)).join("");
  return Array.from({ length: count }, (): Ask => {
    const name =
      word().replace(/[^\p{L}\p{N} _-]/gu, "") || l.pick(["Ann", "ΑΣ", "k"]);
    const other = l.pick([
      word(),
      name,
      name.toUpperCase(),
      name.toLowerCase(),
      `${word()} ${l.pick([name, name.toUpperCase()])}${word()}`,
    ]);
    return { group: "names", op: "N", args: [other, name] };
  });
}

/** What the pack answers for a glance: rays through a small world of a few materials. */
export function glances(seed: number, count: number): Json[] {
  const l = new Luck(seed * 77 + 5);
  const { width, height, tanX, tanY, maxDistance } = glanceProjection;
  return Array.from({ length: count }, () => {
    const salt = l.whole(0, 1e6);
    const palette = [
      "stone",
      "grass_block",
      "oak_door",
      "water",
      "red_wool",
    ].map((name) => `minecraft:${name}`);
    const blockAt = (x: number, y: number, z: number): number => {
      if (y < 0) return y === -1 ? 2 : 1;
      const h =
        Math.imul(x * 374761393 + z * 668265263 + salt, 1274126177) >>> 0;
      return h % 7 === 0 && y < 1 + (h % 4) ? 1 + ((h >>> 8) % 5) : 0;
    };
    const eye = {
      x: l.between(-9, 9),
      y: l.between(1, 5),
      z: l.between(-9, 9),
    };
    const yaw = l.pick([0, 90, -135, l.between(-180, 180)]);
    const pitch = l.pick([0, 45, 90, -90, l.between(-90, 90)]);
    const { forward, right, up } = cameraBasis(
      yaw,
      Math.max(-89, Math.min(89, pitch))
    );
    const rays: number[] = [];
    for (let j = 0; j < height; j++)
      for (let i = 0; i < width; i++) {
        const sx = ((2 * (i + 0.5)) / width - 1) * tanX;
        const sy = (1 - (2 * (j + 0.5)) / height) * tanY;
        const [x, y, z] = (["x", "y", "z"] as const).map(
          (k) => forward[k] + sx * right[k] + sy * up[k]
        ) as [number, number, number];
        const size = Math.hypot(x, y, z);
        let found = [0, 0, 0, 0, 0, 0];
        for (let t = 0.05; t < maxDistance; t += 0.05) {
          const at = [
            Math.floor(eye.x + (x / size) * t),
            Math.floor(eye.y + (y / size) * t),
            Math.floor(eye.z + (z / size) * t),
          ] as const;
          const block = blockAt(...at);
          if (block > 0) {
            const face = l.chance(0.9) ? (y < 0 ? 0 : 2) : l.whole(0, 5);
            found = [block, face, ...at, Math.round(t * 10)];
            break;
          }
        }
        rays.push(...found);
      }
    return {
      camera: { eye, yaw, pitch },
      visible: Array.from({ length: l.whole(0, 5) }, () => ({
        type: l.pick(["player", "zombie", "cow", "item", "villager_v2"]),
        ...(l.chance(0.4) ? { name: l.pick(["Ann Lee", "Zed", ""]) } : {}),
        position: {
          x: eye.x + l.between(-7, 7),
          y: eye.y - 1.62,
          z: eye.z + l.between(-7, 7),
        },
      })),
      glance: { stride: 6, palette, rays },
    };
  });
}

/** Every random request of one part. */
export function randomAsks(part: string, seed: number, scale: number): Ask[] {
  const l = new Luck(seed * 1000 + part.length * 7 + part.charCodeAt(0));
  const n = (count: number) => Math.ceil(count * scale);
  if (part === "runs")
    return [
      ...runs(l, n(6000)),
      ...runs(l, n(3000)).map((a): Ask => ({
        ...a,
        group: "runs that end right then",
        op: "w",
      })),
    ];
  return [
    { group: "all letters", op: "L", args: [] },
    ...NEARLY.map((p): Ask => ({ group: "pictures", op: "V", args: [p] })),
    ...scenes(l, n(24000)),
    ...strikes(l, n(3000)),
    ...fights(l, n(4000)),
    ...roles(l, n(1500)),
    ...outcomes(l, n(3000)),
    ...memories(l, n(1000)),
    ...replies(l, n(5000)),
    ...requests(l, n(6000)),
    ...pauses(l, n(2000)),
    ...names(l, n(6000)),
  ];
}
