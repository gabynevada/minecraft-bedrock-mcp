/**
 * What goals.ts runs on both bridges: goals, the worlds they meet, the answers of the decision service
 * and what clients do meanwhile. Nothing here depends on the clock but the scenes that are about time.
 */
import type { AgentInput, AgentTask, Point } from "../../src/agent/protocol.js";
import { ADMIN, as, OTHER, PLAYER, TEAM, type Who } from "./agent-bridges.js";
import type { Planned } from "./agent-world.js";
import {
  FOREVER,
  hit,
  item,
  LONG_AGO,
  type Play,
  point,
  seen,
  type Stage,
  threat,
} from "./goal-world.js";
import type { Answered } from "./jev-service.js";
import { type Json, type JsonObject, random } from "./two-bridges.js";

/** What the fake service gets to see of a request. */
export interface Asked {
  n: number;
  state: JsonObject;
  questions: Record<string, { criteria: Record<string, string> }>;
}
export type Service = (asked: Asked) => Answered;

/** What a scene can do on one side. Every result it gets is compared. */
export interface Actor {
  readonly stage: Stage;
  /** Calls the tool `agent_goal`, or another one. */
  goal(args: JsonObject, who?: Who): Promise<JsonObject>;
  tool(name: string, args: JsonObject, who?: Who): Promise<JsonObject>;
  /** Starts the scene's goal and returns its ID. */
  start(more?: JsonObject, who?: Who): Promise<string>;
  /** Waits until a goal has ended or is paused, and records how it stands. */
  ended(id: string): Promise<JsonObject>;
  /**
   * Starts the scene's goal, or calls `agent_goal`, and hangs up `ms` after the world is that far.
   */
  leave(
    work: "start" | JsonObject,
    done: (s: Stage) => boolean,
    ms: number
  ): Promise<void>;
  /** Waits for the world, for at most ten seconds. */
  until(done: (s: Stage) => boolean): Promise<void>;
  /** The simulated pack and the bridge itself. */
  drop(): Promise<void>;
  restartWorld(): Promise<void>;
  restartBridge(): Promise<void>;
  /** Reports about the player. */
  tell(kind: "damage" | "threat" | "navigation"): void;
  expireLeases(): void;
}

export interface Scene {
  name: string;
  /** Whose player it is, and who starts the goal. */
  who?: Who;
  goal: JsonObject;
  more?: JsonObject;
  play: () => Play;
  service?: () => Service;
  drive?: (a: Actor) => Promise<void>;
  /** How it ends on the TypeScript side: a part of what is recorded. */
  says: string;
  /** Only that the looks at a running action are as many depends on luck. */
  manyLooks?: true;
  /** A name in every question of this scene, to tell them from those of others at the same time. */
  mark?: string;
}

/** Picks an activity by the start of its name, and an option in it. Without a match, the first. */
export const choose =
  (activity = "", option = ""): Service =>
  ({ questions }) => {
    const pick: Record<string, string> = {};
    for (const [id, { criteria }] of Object.entries(questions)) {
      const names = Object.keys(criteria);
      const want = id === "activity" ? activity : option;
      pick[id] =
        names.find((name) => want && name.startsWith(want)) ?? names[0]!;
    }
    return { pick };
  };
/** Answers in turn, and then like the last one. */
export const inTurn =
  (...all: Service[]): Service =>
  (asked) =>
    all[Math.min(asked.n, all.length) - 1]!(asked);
const fixed =
  (answer: Answered): Service =>
  () =>
    answer;

const cycle = (id: string) => ({
  action: "wait",
  goal_id: id,
  wait_ms: 10_000,
});

// ── Follow, retreat and farm ───────────────────────────────────────────────

const follow = { type: "follow", entity_id: "guide" };
const guideAt = (z: number, bearing = 0) =>
  seen("guide", "player", point(0.5, 64, z), { bearing });
const guide = (z = 5.5, more: Play = {}): Play => ({
  setup: (s) => void (s.visible = [guideAt(z)]),
  ...more,
});
const crop: Point = point(1, 64, 2);
const farm = { type: "farm", position: { ...crop } };
const wheat = (growth: number, distance = 2) => ({
  position: { ...crop },
  block: "minecraft:wheat",
  states: { growth },
  face: "Up",
  distance,
});
const soil = {
  position: { ...crop, y: 63 },
  block: "minecraft:farmland",
  states: { moisturized_amount: 7 },
  face: "Up",
  distance: 2.4,
};
const block = (type: string, states: JsonObject = {}) =>
  JSON.stringify({ type, states });
/** A field that yields to the right actions. */
const field = (more: Play = {}): Play => ({
  setup: (s) => {
    s.blocks = [wheat(7) as never, soil as never];
    s.slots = [item(12, "wheat_seeds")];
  },
  act: (s, input) => {
    if (input.action === "mine") {
      s.blocks = [soil as never];
      return {
        ms: 60,
        evidence: {
          before: block("minecraft:wheat", { growth: 7 }),
          after: block("minecraft:air"),
        },
      };
    }
    if (input.action === "equip") {
      s.slots = [item(0, "wheat_seeds")];
      s.selected = 0;
    }
    if (input.action === "place") {
      s.blocks = [wheat(0) as never, soil as never];
      return {
        ms: 60,
        evidence: { after: block("minecraft:wheat", { growth: 0 }) },
      };
    }
    return undefined;
  },
  ...more,
});
const farming = { behavior: { allow_block_breaking: true } };
const zombie = (z: number, id = "z1") =>
  seen(id, "zombie", point(0.5, 64, z), { health: 20 });

export const simple: Scene[] = [
  {
    name: "follows until near",
    goal: follow,
    play: guide,
    says: "GOAL_REACHED",
  },
  {
    name: "is near already",
    goal: follow,
    play: () => guide(2),
    says: "GOAL_REACHED",
  },
  {
    name: "turns to a guide aside, then walks",
    who: ADMIN,
    goal: { ...follow, distance: 2 },
    play: () => ({
      setup: (s) => void (s.visible = [guideAt(4.5, 40)]),
      act: (s, { action }) => {
        if (action === "turn") s.visible = [guideAt(4.5)];
      },
    }),
    says: "GOAL_REACHED",
  },
  {
    name: "searches in vain",
    goal: follow,
    play: () => ({}),
    says: "TARGET_NOT_VISIBLE",
  },
  {
    name: "finds the guide after a search",
    goal: follow,
    play: () => ({
      look: (s, n) => void (n === 4 && (s.visible = [guideAt(4.5)])),
    }),
    says: "GOAL_REACHED",
  },
  {
    name: "finds no safe step",
    goal: follow,
    play: () =>
      guide(9, {
        look: (s, n) =>
          void (n === 3 && (s.steps = { forward: false, backward: true })),
      }),
    says: "NO_SAFE_STEP",
  },
  {
    name: "fails twice",
    goal: follow,
    play: () =>
      guide(9, {
        act: (_s, _i, n) =>
          n === 2 || n === 3 ? { ms: 0, reason: "BLOCKED" } : undefined,
      }),
    says: "REPEATED_ACTION_FAILURE",
  },
  {
    name: "runs out of actions",
    goal: follow,
    more: { limits: { max_actions: 3 } },
    play: () => guide(30),
    says: "CONTROL_LIMIT",
  },
  {
    name: "sees a dead character",
    goal: follow,
    play: () =>
      guide(9, {
        look: (_s, n, _t, m) => void (n === 2 && (m.lifecycle = "dead")),
      }),
    says: "CHARACTER_NOT_ALIVE",
  },
  {
    name: "gets no answer to an action",
    goal: follow,
    play: () =>
      guide(9, {
        task: (_s, { input }) =>
          input.action === "move"
            ? { statusCode: -1, statusMessage: "GUARD_FAILED" }
            : undefined,
      }),
    says: "RESULT_UNKNOWN",
  },
  {
    name: "looks and is refused",
    goal: follow,
    play: () =>
      guide(9, {
        look: (_s, n) =>
          n === 2
            ? { statusCode: -1, statusMessage: "PERCEPTION_FAILED" }
            : undefined,
      }),
    says: "CONTROLLER_UNAVAILABLE",
  },
  {
    name: "finds the player busy",
    goal: follow,
    play: () =>
      guide(9, {
        look: (_s, n, _t, m) => {
          if (n === 2)
            m.current = {
              result: {
                action_id: "x",
                action: "wait",
                state: "running",
                reason: null,
                elapsed_ticks: 0,
                evidence: {},
              },
              due: FOREVER,
              looks: 0,
              reason: null,
              ticks: 1,
            };
        },
      }),
    says: "CONTROL_BUSY",
  },
  {
    name: "takes time to act",
    goal: follow,
    play: () =>
      guide(5.5, {
        act: (s, { action, forward }) => {
          if (action !== "move") return undefined;
          s.position.z += forward ? 0 : 0;
          return { ms: 60 };
        },
      }),
    manyLooks: true,
    says: "GOAL_REACHED",
  },
  {
    name: "backs away",
    goal: { type: "retreat", entity_types: ["zombie", "creeper"], distance: 5 },
    play: () => ({
      setup: (s) =>
        void (s.visible = [zombie(3), zombie(2.5, "z2"), guideAt(1)]),
    }),
    says: "GOAL_REACHED",
  },
  {
    name: "retreats and cannot step back",
    goal: { type: "retreat" },
    play: () => ({
      setup: (s) => {
        s.visible = [zombie(3)];
        s.steps = { forward: true, backward: false };
      },
    }),
    says: "NO_SAFE_STEP",
  },
  {
    name: "harvests and replants",
    goal: farm,
    more: farming,
    play: field,
    manyLooks: true,
    says: "VERIFIED_PLANTING",
  },
  {
    name: "finds a young crop",
    goal: farm,
    more: farming,
    play: () => field({ setup: (s) => void (s.blocks = [wheat(3) as never]) }),
    says: "CROP_NOT_MATURE",
  },
  {
    name: "finds no crop",
    goal: farm,
    more: farming,
    play: () => ({}),
    says: "TARGET_NOT_VISIBLE_OR_NOT_WHEAT",
  },
  {
    name: "harvests without seeds",
    goal: farm,
    more: farming,
    play: () =>
      field({
        setup: (s) => void (s.blocks = [wheat(7) as never, soil as never]),
      }),
    manyLooks: true,
    says: "SEEDS_REQUIRED",
  },
  {
    name: "flees while it farms",
    goal: farm,
    more: {
      behavior: {
        allow_block_breaking: true,
        threat_response: "retreat",
        threat_distance: 4,
      },
    },
    play: () => {
      const plain = field();
      return {
        ...plain,
        look: (s, n) => {
          if (n === 2) s.visible = [zombie(2.5)];
        },
      };
    },
    manyLooks: true,
    says: "VERIFIED_PLANTING",
  },
  {
    name: "asks the service",
    goal: follow,
    more: { decision: "jev" },
    play: guide,
    service: () => choose("", ""),
    says: "GOAL_REACHED",
  },
  {
    name: "gets told to plan",
    goal: follow,
    more: { decision: "jev" },
    play: guide,
    service: () => inTurn(choose(), choose("", "request_plan")),
    says: "PLANNER_REQUESTED",
  },
  {
    name: "gets an unsure answer",
    goal: follow,
    more: { decision: "jev" },
    play: guide,
    service: () => fixed({ body: "unsure" }),
    says: "LOW_CONFIDENCE",
  },
  {
    name: "has no questions left",
    goal: follow,
    more: { decision: "jev", limits: { max_model_calls: 2 } },
    play: () => guide(12),
    service: () => choose(),
    says: "MODEL_CALL_LIMIT",
  },
  {
    name: "may not ask at all",
    goal: follow,
    more: { decision: "jev", limits: { max_model_calls: 0 } },
    play: guide,
    service: () => choose(),
    says: "MODEL_CALL_LIMIT",
  },
  ...(
    [
      [{ status: 401 }, "JEV_AUTH_ERROR"],
      [{ status: 400 }, "JEV_REQUEST_REJECTED"],
      [{ status: 429 }, "CONTROLLER_UNAVAILABLE"],
      [{ status: 503 }, "CONTROLLER_UNAVAILABLE"],
      [{ body: "{" }, "JEV_INVALID_RESPONSE"],
      [{ silent: true }, "CONTROLLER_UNAVAILABLE"],
      [{ pick: { action: "invented" } }, "JEV_INVALID_DECISION"],
    ] as Array<[Answered, string]>
  ).map(([answer, says]): Scene => ({
    name: `asks and gets ${JSON.stringify(answer)}`,
    goal: follow,
    more: { decision: "jev" },
    play: guide,
    service: () => inTurn(choose(), fixed(answer)),
    says,
  })),
];

// ── Protect ────────────────────────────────────────────────────────────────

const protect = { type: "protect", player: "Gaby", calm_check_ms: 0 };
const wardAt = (z: number) =>
  seen("ward", "player", point(0.5, 64, z), { health: 20 });
const wolf = (z: number, more = {}) =>
  seen("wolf", "wolf", point(1.5, 64, z), { health: 8, ...more });
const kit = () => [
  item(0, "iron_sword", "melee"),
  item(1, "bow", "bow"),
  item(2, "arrow", undefined, { count: 12 }),
  item(3, "potion", "healing"),
];
const armed = (s: Stage, z = 2.5) => {
  s.visible = [wardAt(z)];
  s.slots = kit();
};
/** The ward is in sight, and nothing else happens. */
const track = (s: Stage) => {
  s.ward.tracking = {
    state: "tracking",
    last_seen_tick: s.tick,
    last_seen_position: {
      ...(s.visible.find((e) => e.entity_id === "ward")?.position ??
        point(0.5, 64, 2.5)),
    },
    reacquisitions: 0,
  };
  s.ward.incoming = { tick: s.tick, complete: false, threats: [] };
};
const bite = (s: Stage, id = "e1", victim = "ward") => {
  s.visible = [wardAt(2.5), wolf(3)];
  s.events.push(hit(id, s, victim, "wolf"));
  if (victim === "ward") s.ward.observed_damage += 3;
  else {
    s.ward.observed_self_damage! += 3;
    s.health! -= 3;
  }
};
/** A guardian whose ward is bitten once, at the second look. */
const attacked = (more: Play = {}): Play => ({
  setup: (s) => armed(s),
  look: (s, n) => void (n === 2 && bite(s)),
  ...more,
});
/** Lets a goal go on for some looks, and ends it by a refusal of the pack. */
const endAfter =
  (looks: number, reason = "PROTECTION_REVOKED") =>
  (s: Stage, n: number) => {
    if (n === looks) s.ward.reason = s.hunted.reason = reason;
  };
const both =
  (...parts: Array<NonNullable<Play["look"]>>): NonNullable<Play["look"]> =>
  (s, n, task, m) => {
    for (const part of parts) {
      const reply = part(s, n, task, m);
      if (reply) return reply;
    }
    return undefined;
  };
const biteAt =
  (at: number, victim = "ward") =>
  (s: Stage, n: number) =>
    void (n === at && bite(s, `e${at}`, victim));
/** Fights with the first weapon until the pack ends it. */
const fight = (looks: number, more: Play = {}): Play =>
  attacked({ look: both(biteAt(2), endAfter(looks)), ...more });
const failing =
  (reason: string) =>
  (_s: Stage, input: AgentInput): Planned | undefined =>
    input.behavior?.kind === "engage" ? { ms: 0, reason } : undefined;

export const guarding: Scene[] = [
  {
    name: "watches a calm ward",
    goal: protect,
    play: () => ({ setup: (s) => armed(s), look: both(track, endAfter(8)) }),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "walks along with a ward",
    who: ADMIN,
    goal: {
      type: "protect",
      player_entity_id: "ward",
      follow_distance: 2,
      calm_check_ms: 0,
    },
    play: () => ({
      setup: (s) => armed(s, 9),
      look: both(
        track,
        (s, n) => {
          if (s.navigation)
            s.navigation["state"] = [
              "walking",
              "routing",
              "holding",
              "airborne",
              "blocked",
              "searching",
              "interrupted",
              "expired",
            ][n % 8]!;
        },
        endAfter(20)
      ),
    }),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "strikes back for the ward",
    goal: protect,
    play: () => fight(8),
    service: () => choose("attacker", "melee"),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "shoots, heals and escapes",
    goal: { ...protect, defensive_movement: true },
    play: () =>
      fight(12, {
        setup: (s) => {
          armed(s);
          s.health = 9;
        },
      }),
    service: () =>
      inTurn(
        choose("attacker", "bow"),
        choose("recover"),
        choose("escape"),
        choose("attacker", "melee_0_side"),
        choose("attacker", "side"),
        choose("escort")
      ),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "defends itself",
    goal: protect,
    play: () =>
      attacked({
        look: both(
          (s, n) => void (n === 2 && bite(s, "own", s.me)),
          endAfter(7)
        ),
      }),
    service: () => choose("attacker"),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "holds its shield and uses the gap",
    goal: protect,
    play: () => ({
      setup: (s) => {
        armed(s);
        s.shield = true;
        s.health = 12;
      },
      look: both((s, n) => {
        if (n === 2) bite(s, "own", s.me);
        if (n >= 2)
          s.ward.incoming = {
            tick: s.tick,
            complete: false,
            threats: [threat("wolf", s)],
          };
        if (s.acts >= 2) {
          s.visible = [wardAt(2.5), wolf(6)];
          s.ward.incoming = { tick: s.tick, complete: false, threats: [] };
        }
      }, endAfter(12)),
      act: (s, input) =>
        input.behavior?.kind === "brace"
          ? {
              ms: 0,
              evidence: {
                shield_hold_ticks: 12,
                separation_gain: 2,
                shield_gap: { threat_id: "wolf", observed_tick: s.tick },
                threat_id: "wolf",
                final_distance: 5.2,
                initial_distance: 2.9,
                completed_tick: s.tick,
              },
            }
          : undefined,
    }),
    service: () => (asked) => {
      const activities = Object.keys(asked.questions["activity"]!.criteria);
      const shield = Object.entries(asked.questions).find(
        ([, q]) => "shield" in q.criteria
      );
      return shield && asked.n < 3
        ? choose(shield[0], "shield")(asked)
        : choose(activities.includes("recover") ? "recover" : "attacker")(
            asked
          );
    },
    says: "PROTECTION_REVOKED",
  },
  {
    name: "loses its ward",
    // It looks once a second then, so the time must not end near a look.
    goal: { ...protect, lost_contact_timeout_ms: 1500 },
    play: () => ({
      setup: (s) => armed(s),
      look: (s, n) => {
        if (n === 3) s.visible = [];
        s.lively = n < 3;
      },
    }),
    says: "TARGET_LOST",
  },
  {
    name: "sees its ward leave for another dimension and return",
    goal: protect,
    play: () => ({
      setup: (s) => armed(s),
      look: both((s, n) => {
        if (n === 3) s.ward.reason = "TARGET_DIMENSION_CHANGED";
        if (n === 6) delete s.ward.reason;
      }, endAfter(9)),
    }),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "waits until it lands",
    goal: protect,
    play: () => ({
      setup: (s) => {
        armed(s);
        s.health = 4;
        s.slots = [];
      },
      look: both((s, n) => {
        if (n === 2) {
          bite(s);
          s.visible = [wardAt(2.5)];
          s.steps = { forward: false, backward: false };
          s.onGround = false;
        }
        if (n === 5) s.onGround = true;
      }),
    }),
    service: () => choose(),
    says: "needs_plan",
  },
  {
    name: "never lands",
    goal: protect,
    play: () => ({
      setup: (s) => {
        armed(s);
        s.health = 4;
        s.slots = [];
        s.steps = { forward: false, backward: false };
        s.onGround = false;
        bite(s);
        s.visible = [wardAt(2.5)];
      },
    }),
    service: () => choose(),
    says: "LANDING_RECOVERY_EXHAUSTED",
  },
  {
    name: "cannot see the attacker for long",
    goal: protect,
    play: () => attacked({ act: failing("DEFENSE_ATTACKER_NOT_VISIBLE") }),
    service: () => choose("attacker"),
    says: "COMBAT_VISIBILITY_EXHAUSTED",
  },
  {
    name: "fails three times",
    goal: protect,
    play: () => attacked({ act: failing("ITEM_CHANGED") }),
    service: () => choose("attacker"),
    says: "ITEM_CHANGED",
  },
  {
    name: "fights without effect",
    goal: protect,
    play: () =>
      attacked({
        act: (_s, input) =>
          input.behavior?.kind === "engage"
            ? {
                ms: 0,
                evidence: { strikes: 0, distance_moved: 0, outcome: "timeout" },
              }
            : undefined,
      }),
    service: () => choose("attacker"),
    says: "NO_BEHAVIOR_PROGRESS",
  },
  {
    name: "reconsiders until the end",
    goal: protect,
    play: () => attacked(),
    service: () => choose("attacker", "reassess"),
    says: "REASSESSMENT_EXHAUSTED",
  },
  {
    name: "reconsiders once",
    goal: protect,
    play: () => fight(7),
    service: () => inTurn(choose("attacker", "reassess"), choose("attacker")),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "acts on a slow answer after another look",
    goal: protect,
    play: () => fight(9),
    service: () => (asked) => ({
      ...(choose("attacker")(asked) as { pick: Record<string, string> }),
      late: 450,
    }),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "drops a slow answer when the attacker is gone",
    goal: protect,
    play: () =>
      attacked({
        look: both(
          biteAt(2),
          (s, n) => void (n === 3 && (s.visible = [wardAt(2.5)])),
          endAfter(6)
        ),
      }),
    service: () => (asked) => ({
      ...(choose("attacker")(asked) as { pick: Record<string, string> }),
      late: 450,
    }),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "drops a slow answer when the item is gone",
    goal: protect,
    play: () =>
      attacked({
        look: both(
          biteAt(2),
          (s, n) => void (n === 3 && (s.slots = [])),
          endAfter(7)
        ),
      }),
    service: () => (asked) => ({
      ...(choose("attacker", "melee")(asked) as {
        pick: Record<string, string>;
      }),
      late: 450,
    }),
    says: "PROTECTION_REVOKED",
  },
  ...(
    [
      [{ status: 401 }, "JEV_AUTH_ERROR"],
      [{ status: 422 }, "JEV_REQUEST_REJECTED"],
      [{ status: 429 }, "JEV_RATE_LIMITED"],
      [{ status: 500 }, "JEV_OVERLOADED"],
      [{ body: "[]" }, "JEV_INVALID_RESPONSE"],
      [{ silent: true }, "JEV_TIMEOUT"],
      [{ pick: { activity: "invented" } }, "JEV_INVALID_DECISION"],
    ] as Array<[Answered, string]>
  ).map(([answer, says]): Scene => ({
    name: `fights and gets ${JSON.stringify(answer)}`,
    goal: protect,
    play: () => attacked(),
    service: () => inTurn(choose("attacker"), fixed(answer)),
    says,
  })),
  {
    name: "recovers from two bad answers",
    goal: protect,
    play: () => fight(9),
    service: () =>
      inTurn(
        fixed({ status: 503 }),
        fixed({ status: 429 }),
        choose("attacker")
      ),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "has no questions left in a fight",
    goal: protect,
    more: { limits: { max_model_calls: 2 } },
    play: () => attacked(),
    service: () => choose("attacker"),
    says: "MODEL_CALL_LIMIT",
  },
  {
    name: "runs out of actions in a fight",
    goal: protect,
    more: { limits: { max_actions: 4 } },
    play: () => attacked(),
    service: () => choose("attacker"),
    says: "ACTION_LIMIT",
  },
  {
    name: "ends its last action and then itself",
    goal: protect,
    more: { limits: { max_actions: 5 } },
    play: () => attacked(),
    service: () => choose("attacker"),
    says: "CONTROL_LIMIT",
  },
  {
    name: "dies",
    goal: protect,
    play: () =>
      attacked({
        look: both(
          biteAt(2),
          (_s, n, _t, m) => void (n === 5 && (m.lifecycle = "dead"))
        ),
      }),
    service: () => choose("attacker"),
    says: "WORLD_OR_CHARACTER_CHANGED",
  },
  {
    name: "gets an order that the pack refuses",
    goal: protect,
    play: () => ({
      setup: (s) => armed(s),
      order: (_s, config) =>
        config
          ? { statusCode: -1, statusMessage: "PROTECT_PLAYER_NOT_VISIBLE" }
          : undefined,
    }),
    says: "PROTECT_PLAYER_NOT_VISIBLE",
  },
  {
    name: "is seen by the pack under another order",
    goal: protect,
    play: () => ({
      setup: (s) => armed(s),
      look: (s, n) =>
        void (n === 3 && (s.order = { ...s.order!, registration: "other" })),
    }),
    says: "PROTECTION_UNAVAILABLE",
  },
  {
    name: "looks again after refusals",
    goal: protect,
    play: () => ({
      setup: (s) => armed(s),
      look: both(
        (_s, n) =>
          n === 3 || n === 4
            ? { statusCode: -1, statusMessage: "PACK_TASK_TIMEOUT" }
            : undefined,
        endAfter(7)
      ),
    }),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "looks in vain",
    goal: protect,
    play: () => ({
      setup: (s) => armed(s),
      look: (_s, n) =>
        n >= 3
          ? { statusCode: -1, statusMessage: "BRIDGE_BACKPRESSURE" }
          : undefined,
    }),
    says: "BRIDGE_BACKPRESSURE",
  },
  {
    name: "is told something odd by the pack",
    goal: protect,
    play: () => ({
      setup: (s) => armed(s),
      look: (_s, n) =>
        n >= 3
          ? { statusCode: -1, statusMessage: "secret http://10.0.0.1/ text" }
          : undefined,
    }),
    says: "OBSERVATION_UNAVAILABLE",
  },
  {
    name: "ignores a player that hits",
    goal: {
      ...protect,
      allow_player_retaliation: false,
      engage_hostiles: true,
      hostile_radius: 5,
    },
    play: () => ({
      setup: (s) => armed(s),
      look: both((s, n) => {
        if (n === 2) {
          s.visible = [
            wardAt(2.5),
            seen("bob", "player", point(1.5, 64, 2)),
            zombie(5),
          ];
          s.events.push(
            hit("p", s, "ward", "bob"),
            hit("h", s, "ward", "z1", { cause: "hostile_approach", damage: 0 }),
            hit("old", s, "ward", "wolf", { expires_at: LONG_AGO }),
            hit("dark", s, "ward", undefined)
          );
        }
      }, endAfter(7)),
    }),
    service: () => choose("attacker"),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "looks at everything after a hit that was reported",
    goal: protect,
    play: () => ({
      setup: (s) => armed(s),
      // Nothing follows on the sixth look, so the goal waits for the report.
      look: both(track, (s, n) => void (s.lively = n !== 6), endAfter(12)),
    }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks === 6);
      a.tell("damage");
      a.tell("navigation");
      await a.ended(id);
    },
    says: '"observation_profile":"escort"',
  },
  {
    name: "gets an answer after its time",
    goal: protect,
    play: () => fight(8),
    service: () =>
      inTurn(
        (asked) => ({
          ...(choose("attacker")(asked) as { pick: Record<string, string> }),
          late: 1350,
        }),
        choose("attacker")
      ),
    says: "JEV_TIMEOUT",
  },
  {
    name: "takes time to fight",
    goal: protect,
    play: () =>
      fight(8, {
        act: (_s, input) =>
          input.behavior?.kind === "engage"
            ? { ms: 180, evidence: { strikes: 1, outcome: "target_hit" } }
            : undefined,
      }),
    service: () => choose("attacker"),
    manyLooks: true,
    says: "PROTECTION_REVOKED",
  },
];

// ── Persistent protection ──────────────────────────────────────────────────

const lasting = { ...protect, persistent: true };
const long = { limits: { duration_ms: 120_000, max_actions: 5000 } };
const chest = { ...lasting, resupply: { x: 5, y: 64, z: 5 } };
/** Cancels a persistent goal once something has happened. */
const cancelOnce =
  (done: (s: Stage) => boolean) =>
  async (a: Actor): Promise<void> => {
    const id = await a.start();
    await a.until(done);
    await a.goal({ action: "cancel", goal_id: id });
  };
/** Every look after this one is never answered, so that a goal stands still. */
const holdAt = (looks: number) => (_s: Stage, n: number) =>
  n >= looks ? { silent: true as const } : undefined;

export const persistent: Scene[] = [
  {
    name: "starts over after a refusal",
    goal: lasting,
    more: long,
    play: () => ({
      setup: (s) => armed(s),
      look: both(
        (s, n) =>
          void (s.ward.reason =
            n === 3 || n === 6 ? "PROTECTION_REVOKED" : (undefined as never)),
        holdAt(9)
      ),
    }),
    drive: cancelOnce((s) => s.looks >= 9),
    says: '"recoveries":2',
  },
  {
    name: "respawns and restocks",
    goal: chest,
    more: long,
    play: () => ({
      setup: (s) => void (s.visible = [wardAt(2.5)]),
      look: both((s, n, _t, m) => {
        if (n === 5) m.lifecycle = "dead";
        if (n === 6) s.slots = kit();
      }, holdAt(9)),
    }),
    drive: cancelOnce((s) => s.looks >= 9),
    says: '"respawns":1',
  },
  {
    name: "goes on without its chest",
    goal: chest,
    more: long,
    play: () => ({
      setup: (s) => void (s.visible = [wardAt(2.5)]),
      act: (_s, input) =>
        input.behavior?.kind === "resupply"
          ? {
              ms: 0,
              reason: "CHEST_UNREACHABLE",
              evidence: { remaining_distance: 7.25 },
            }
          : undefined,
      look: holdAt(5),
    }),
    drive: cancelOnce((s) => s.looks >= 5),
    says: "CHEST_UNREACHABLE 7.3 blocks from the chest",
  },
  {
    name: "begins with a player that is away",
    who: ADMIN,
    goal: { ...lasting, navigation: { recovery: "never" } },
    more: long,
    play: () => ({
      setup: (s, m) => {
        armed(s);
        m.lifecycle = "absent";
      },
      look: holdAt(4),
    }),
    drive: cancelOnce((s) => s.looks >= 4),
    says: '"action":"join"',
  },
  {
    name: "stops when a key is wrong",
    goal: lasting,
    more: long,
    play: () => attacked(),
    service: () => fixed({ status: 403 }),
    says: "JEV_AUTH_ERROR",
  },
  {
    name: "goes on after three late answers",
    goal: lasting,
    more: long,
    play: () => attacked({ look: both(biteAt(2), holdAt(9)) }),
    service: () =>
      inTurn(
        ...Array.from({ length: 3 }, () => fixed({ status: 503 })),
        choose("attacker")
      ),
    drive: cancelOnce((s) => s.looks >= 9),
    says: '"last_reason":"JEV_OVERLOADED"',
  },
  {
    name: "protects again after the world started again",
    who: ADMIN,
    goal: lasting,
    more: long,
    play: () => ({
      setup: (s) => armed(s), // The world starts again during the third look.
      look: both(
        (_s, n) => (n === 3 ? { silent: true } : undefined),
        holdAt(12)
      ),
    }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks === 3);
      await a.restartWorld();
      await a.until((s) => s.looks >= 12);
      await a.goal({ action: "cancel", goal_id: id });
    },
    says: "cancelled",
  },
  {
    name: "ends with its model calls",
    goal: lasting,
    more: { limits: { max_model_calls: 1 } },
    play: () => attacked(),
    service: () => choose("attacker"),
    says: "MODEL_CALL_LIMIT",
  },
];

// ── Hunt ───────────────────────────────────────────────────────────────────

const hunt = { type: "hunt", players: ["Ann", "Bob"], head_start_ms: 0 };
const ann = (z: number, x = 0.5) =>
  seen("ann", "player", point(x, 64, z), { name: "Ann", health: 20 });
const quarry = (s: Stage, state = "hunting", more: JsonObject = {}) => {
  s.hunted.quarry = [
    { name: "Ann", entity_id: "ann", state, kills: 0, ...more } as never,
    { name: "Bob", state: "offline", kills: 0 },
  ];
};
const kill = (s: Stage, name: string, i = 0) => {
  const q = s.hunted.quarry[i]!;
  q.state = "killed";
  q.kills = 1;
  s.hunted.kills.push({
    kill_id: `k${s.hunted.kills.length}`,
    tick: s.tick,
    quarry_id: q.entity_id ?? "bob",
    name,
    cause: "entityAttack",
  });
};
const chase = (z: number, look?: Play["look"], more: Play = {}): Play => ({
  setup: (s) => {
    quarry(s);
    s.visible = [ann(z)];
    s.slots = kit();
  },
  ...(look ? { look } : {}),
  ...more,
});

export const hunting: Scene[] = [
  {
    name: "pursues, strikes and kills one",
    who: ADMIN,
    goal: { ...hunt, until: "first_kill" },
    play: () =>
      chase(14, (s) => {
        if (s.acts === 2) s.visible = [ann(3.5)];
        if (s.acts === 4) kill(s, "Ann");
      }),
    service: () => choose("quarry", "melee"),
    says: "FIRST_KILL",
  },
  {
    name: "kills all",
    goal: {
      ...hunt,
      arena: { center: { x: 0, y: 64, z: 0 }, radius: 40 },
      announce: false,
    },
    play: () =>
      chase(3.5, (s) => {
        if (s.acts === 1 && s.hunted.kills.length === 0) {
          kill(s, "Ann");
          s.hunted.quarry[1] = {
            name: "Bob",
            entity_id: "bob",
            state: "hunting",
            kills: 0,
          };
          s.visible = [seen("bob", "player", point(0.5, 64, 4.5))];
        }
        if (s.acts === 3 && s.hunted.kills.length === 1) kill(s, "Bob", 1);
      }),
    service: () => choose("quarry"),
    says: "ALL_KILLED",
  },
  {
    name: "waits for the head start",
    goal: { ...hunt, head_start_ms: 500, until: "first_kill" },
    play: () =>
      chase(
        12,
        (s) => void (s.acts === 1 && !s.hunted.kills.length && kill(s, "Ann"))
      ),
    says: "FIRST_KILL",
  },
  {
    name: "searches where it saw one, and gives up",
    goal: { ...hunt, arena: { center: { x: 0, y: 64, z: 0 }, radius: 20 } },
    play: () => ({
      setup: (s) =>
        quarry(s, "hunting", {
          last_seen: { position: { x: 9, y: 64, z: 4 }, tick: 990 },
        }),
      act: (_s, input, n) =>
        input.behavior?.kind === "search" && n > 2
          ? { ms: 0, reason: "NO_ROUTE" }
          : undefined,
    }),
    says: "SEARCH_EXHAUSTED",
  },
  {
    name: "returns to its arena",
    goal: { ...hunt, arena: { center: { x: 50, y: 64, z: 50 }, radius: 10 } },
    play: () => ({
      setup: (s) => quarry(s),
      look: endAfter(5, "HUNT_REVOKED"),
    }),
    says: "HUNT_REVOKED",
  },
  {
    name: "sees nobody that it may hunt",
    goal: hunt,
    play: () => ({
      setup: (s) => quarry(s, "grace"),
      look: endAfter(4, "HUNT_REVOKED"),
    }),
    says: "HUNT_REVOKED",
  },
  {
    name: "cannot reach one and shoots",
    goal: hunt,
    play: () =>
      chase(16, endAfter(7, "HUNT_REVOKED"), {
        act: (_s, input) =>
          input.behavior?.kind === "pursue"
            ? { ms: 0, reason: "ROUTE_BLOCKED" }
            : undefined,
      }),
    service: () => choose("quarry", "bow"),
    says: "HUNT_REVOKED",
  },
  {
    name: "defends itself against a mob",
    goal: hunt,
    play: () =>
      chase(
        16,
        both(
          (s, n) => {
            if (n !== 2) return;
            s.visible = [ann(16), wolf(2.5)];
            s.events.push(hit("w", s, s.me, "wolf"));
            s.hunted.observed_self_damage = 3;
            s.health = 5;
          },
          endAfter(9, "HUNT_REVOKED")
        )
      ),
    service: () =>
      inTurn(
        choose("defend"),
        choose("escape"),
        choose("recover"),
        choose("defend")
      ),
    says: "HUNT_REVOKED",
  },
  {
    name: "loses sight in a fight",
    goal: hunt,
    play: () =>
      chase(3.5, undefined, { act: failing("HUNT_TARGET_NOT_VISIBLE") }),
    service: () => choose("quarry"),
    says: "COMBAT_VISIBILITY_EXHAUSTED",
  },
  {
    name: "drops a slow answer when the quarry is gone",
    goal: hunt,
    play: () =>
      chase(
        3.5,
        both(
          (s, n) => void (n === 2 && (s.visible = [])),
          endAfter(5, "HUNT_REVOKED")
        )
      ),
    service: () => (asked) => ({
      ...(choose("quarry")(asked) as { pick: Record<string, string> }),
      late: 450,
    }),
    says: "HUNT_REVOKED",
  },
  {
    name: "gets an order that the pack refuses",
    goal: hunt,
    play: () => ({
      order: (_s, config) =>
        config
          ? { statusCode: -1, statusMessage: "HUNT_PLAYER_FORBIDDEN" }
          : undefined,
    }),
    says: "HUNT_PLAYER_FORBIDDEN",
  },
  {
    name: "hunts respawned ones until its actions end",
    who: ADMIN,
    goal: {
      ...hunt,
      until: "limit",
      respawn_grace_ms: 0,
      allow_retaliation: "mobs_and_players",
    },
    more: { limits: { max_actions: 6 } },
    play: () =>
      chase(4.5, (s) => {
        if (s.acts === 2 && s.hunted.kills.length === 0) {
          s.hunted.kills.push({
            kill_id: "k",
            tick: s.tick,
            quarry_id: "ann",
            name: "Ann",
            cause: "projectile",
          });
          s.hunted.quarry[0] = {
            name: "Ann",
            entity_id: "ann2",
            state: "hunting",
            kills: 1,
          };
          s.visible = [seen("ann2", "player", point(0.5, 64, 4.5)), ann(9, 3)];
        }
      }),
    service: () => choose("quarry", "bow"),
    says: "CONTROL_LIMIT",
  },
  {
    name: "gives up after ten seconds, two looks of which took five",
    goal: { ...hunt, give_up_after_ms: 10_000 },
    play: () => ({
      setup: (s) => quarry(s, "respawning"),
      look: (_s, n) => (n === 2 || n === 3 ? { silent: true } : undefined),
    }),
    says: "QUARRY_LOST",
  },
];

// ── What clients do ────────────────────────────────────────────────────────

const T2 = as(TEAM, "two");
/** Walks for as long as nobody stops it: every second look finds the guide further away. */
const endless = (more: Play = {}): Play => guide(500, more);

const about = (action: string, goal_id: string, more: JsonObject = {}) => ({
  action,
  goal_id,
  ...more,
});

/** Takes its time for the first task of one sort, and lets the scene know by `orders`. */
const slowly =
  (is: (task: AgentTask) => boolean): NonNullable<Play["task"]> =>
  (s, task) => {
    if (s.orders || !is(task)) return undefined;
    s.orders = 1;
    return { before: () => Bun.sleep(150) };
  };
const reached = (s: Stage) => s.orders === 1;

/** Clients that hang up. Only what they wait for ends with them, never the goal. */
export const leaving: Scene[] = [
  ...(
    [
      ["the question about its player", ({ op }) => op === "command"],
      ["the handoff", ({ op }) => op === "delegate"],
    ] as Array<[string, (task: AgentTask) => boolean]>
  ).map(([name, is]): Scene => ({
    name: `begins although its client leaves during ${name}`,
    goal: follow,
    play: () => endless({ look: holdAt(3), task: slowly(is) }),
    drive: async (a) => {
      await a.leave("start", reached, 40);
      await a.until((s) => s.looks >= 3);
      await a.goal({ action: "list" });
      // The same request finds the goal that it started.
      const id = await a.start();
      await a.goal(about("cancel", id));
    },
    says: "CANCELLED",
  })),
  {
    name: "goes on when a client that waits for it leaves",
    goal: follow,
    play: () => endless({ look: holdAt(3) }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks >= 3);
      const other = a.goal(about("wait", id, { wait_ms: 10_000 }));
      await a.leave(about("wait", id, { wait_ms: 10_000 }), () => true, 150);
      await a.goal(about("status", id));
      await a.goal(about("cancel", id));
      await other;
    },
    says: "CANCELLED",
  },
  ...["pause", "cancel"].map((action): Scene => ({
    name: `obeys a ${action} whose client leaves`,
    goal: follow,
    play: () =>
      endless({
        look: holdAt(3),
        task: slowly(({ op }) => op === "release"),
      }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks >= 3);
      // Its owner released the player before the goal began.
      a.stage.orders = 0;
      await a.leave(about(action, id), reached, 40);
      await a.goal(about("wait", id, { wait_ms: 5000 }));
      await a.goal(about(action, id));
      await a.tool("agent", { action: "turn", agent: "Ann", yaw: 0 });
      await a.goal(about("cancel", id));
    },
    says: action === "pause" ? "PAUSED" : "CANCELLED",
  })),
  {
    name: "goes on although the client that resumes it leaves",
    goal: follow,
    play: () =>
      endless({
        look: both(
          (_s, n) => (n === 3 ? { silent: true } : undefined),
          holdAt(5)
        ),
        task: (s, task, m) =>
          s.looks < 3
            ? undefined
            : slowly(({ op }) => op === "delegate")(s, task, m),
      }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks >= 3);
      await a.goal(about("pause", id));
      await a.leave(about("resume", id), reached, 40);
      await a.until((s) => s.looks >= 5);
      await a.goal(about("status", id));
      await a.goal(about("cancel", id));
    },
    says: "CANCELLED",
  },
];

export const control: Scene[] = [
  {
    name: "pauses, changes its behavior and goes on",
    goal: follow,
    play: () =>
      guide(12, {
        look: (s) =>
          s.acts === 3 && s.orders === 0 ? { silent: true } : undefined,
      }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks === 4);
      await a.goal(about("update", id, { behavior: {} }));
      await a.goal(about("pause", id));
      a.stage.orders = 1;
      await a.goal(about("pause", id));
      // The player is free for its owner, and only for the owner.
      await a.tool("agent", { action: "turn", agent: "Ann", yaw: 0 });
      await a.tool("agent", { action: "release" });
      await a.goal(
        about("update", id, {
          behavior: { threat_response: "retreat", threat_types: ["husk"] },
        })
      );
      await a.goal(about("resume", id));
      await a.ended(id);
      for (const action of ["pause", "resume", "cancel", "update"])
        await a.goal(
          about(action, id, action === "update" ? { behavior: {} } : {})
        );
    },
    says: "GOAL_REACHED",
  },
  {
    name: "belongs to its principal, not to a controller",
    goal: follow,
    play: () => endless({ look: holdAt(4) }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks >= 4);
      for (const who of [T2, OTHER, ADMIN]) {
        await a.goal({ action: "list" }, who);
        await a.goal(about("status", id), who);
        if (who !== T2)
          for (const action of ["pause", "resume", "cancel"])
            await a.goal(about(action, id), who);
      }
      await a.goal(about("wait", id, { wait_ms: 0 }), OTHER);
      await a.tool("agent", { action: "jump", agent: "Ann" });
      await a.tool("agent", { action: "jump", agent: "Ann" }, ADMIN);
      await a.tool("jobs", {
        action: "blueprint",
        job_id: "1766534400000_00000000-0000-4000-8000-000000000001",
        generation: "parity-world",
        agent: "Ann",
        blocks: [{ position: { x: 1, y: 64, z: 1 }, block: "stone" }],
      });
      await a.start({ request_id: "second" });
      await a.goal(about("cancel", id), T2);
      await a.tool("agent", { action: "jump", agent: "Ann" });
    },
    says: "GOAL_ALREADY_EXISTS",
  },
  {
    name: "cannot take a player from another controller",
    goal: follow,
    play: guide,
    drive: async (a) => {
      await a.tool("agent", { action: "jump", agent: "Ann" }, T2);
      await a.start();
      await a.start();
      await a.goal({ action: "list" });
      await a.tool("agent", { action: "release" }, T2);
      await a.ended(await a.start({ request_id: "again" }));
    },
    says: "CONTROL_IN_USE",
  },
  {
    name: "gets the same goal for the same request",
    goal: follow,
    play: guide,
    drive: async (a) => {
      const id = await a.start();
      await a.ended(id);
      await a.start({}, T2);
      await a.start({
        goal: { distance: 3, entity_id: "guide", type: "follow" },
        limits: { max_actions: 100 },
      });
      await a.start({ goal: { ...follow, distance: 4 } });
      await a.start({ decision: "rules" });
      await a.start({ agent: "Nobody", request_id: "none" });
      await a.start({ agent: "Nobody", request_id: "none" });
      await a.start({}, OTHER);
    },
    says: "REQUEST_ID_CONFLICT",
  },
  {
    name: "answers calls that wait",
    goal: follow,
    play: () => endless({ look: holdAt(3) }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks >= 3);
      await a.goal(about("wait", id, { wait_ms: 0 }));
      await a.goal(about("wait", id, { wait_ms: 150 }));
      const waits = Array.from({ length: 3 }, () => a.goal(cycle(id)));
      await Bun.sleep(100);
      await a.goal(about("pause", id));
      await Promise.all(waits);
      await a.goal(cycle(id));
      await a.goal(about("cancel", id));
      await a.goal(cycle(id));
    },
    says: "PAUSED",
  },
  {
    name: "refuses what it cannot do",
    goal: follow,
    play: guide,
    drive: async (a) => {
      const none = "00000000-0000-4000-8000-000000000000";
      await a.goal({ action: "list" }, PLAYER);
      for (const action of ["status", "wait", "pause", "resume", "cancel"])
        await a.goal(about(action, none));
      await a.goal(about("update", none, { behavior: {} }));
      for (const odd of [
        {},
        { action: "stop" },
        { action: "list", goal_id: none },
        { action: "status", goal_id: "x" },
        { action: "wait", goal_id: none, wait_ms: 10_001 },
        { action: "update", goal_id: none },
        { action: "start", agent: "Ann", goal: follow },
        {
          action: "start",
          agent: "Ann",
          agent_id: "x",
          request_id: "r",
          goal: follow,
        },
        { action: "start", request_id: "r", goal: follow },
        { action: "start", agent: "Ann", request_id: "r", goal: farm },
        {
          action: "start",
          agent: "Ann",
          request_id: "r",
          goal: protect,
          decision: "auto",
        },
        {
          action: "start",
          agent: "Ann",
          request_id: "r",
          goal: protect,
          behavior: { threat_response: "retreat" },
        },
        {
          action: "start",
          agent: "Ann",
          request_id: "r",
          goal: protect,
          limits: { duration_ms: 300_001 },
        },
        {
          action: "start",
          agent: "Ann",
          request_id: "r",
          goal: { ...protect, resupply: { x: 1, y: 2, z: 3 } },
        },
        {
          action: "start",
          agent: "Ann",
          request_id: "r",
          goal: { ...hunt, players: ["Ann", "Ann"] },
        },
        {
          action: "start",
          agent: "Ann",
          request_id: "r",
          goal: follow,
          limits: { max_actions: 0 },
        },
      ] as JsonObject[])
        await a.goal(odd);
    },
    says: "GOAL_NOT_FOUND",
  },
  {
    name: "cannot resume in another world",
    who: ADMIN,
    goal: protect,
    play: () => ({ setup: (s) => armed(s), look: holdAt(4) }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks >= 4);
      await a.goal(about("pause", id), ADMIN);
      await a.restartWorld();
      await a.goal(about("resume", id), ADMIN);
      await a.tool("agent", { action: "join", agent: "Ann" }, ADMIN);
      await a.goal(about("resume", id), ADMIN);
      await a.goal(about("status", id), ADMIN);
    },
    says: "WORLD_OR_CHARACTER_CHANGED",
  },
  {
    name: "keeps its hunt through a pause",
    goal: hunt,
    play: () =>
      chase(3.5, (s) => {
        if (s.orders === 1 && s.acts === 1 && !s.hunted.kills.length)
          kill(s, "Ann");
        if (s.orders === 2 && s.hunted.quarry[0]!.name === "Ann") {
          s.hunted.kills = [];
          s.hunted.quarry = [
            { name: "Bob", entity_id: "ann", state: "hunting", kills: 0 },
          ];
        }
        if (s.orders === 2 && s.acts === 3 && !s.hunted.kills.length)
          kill(s, "Bob");
        // It learns of the kill with the second look, and the third one never ends.
        return s.orders === 1 && s.looks >= 3 ? { silent: true } : undefined;
      }),
    service: () => choose("quarry"),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks >= 3);
      await a.goal(about("pause", id));
      await a.goal(about("resume", id));
      await a.ended(id);
    },
    says: '"killed":["Ann"',
  },
  {
    name: "ends when its time is over",
    goal: follow,
    more: { limits: { duration_ms: 700 } },
    play: () => endless({ look: holdAt(3) }),
    says: "CONTROL_LIMIT",
  },
  {
    name: "ends when its time is over during a pause",
    goal: protect,
    more: { limits: { duration_ms: 900 } },
    play: () => ({ setup: (s) => armed(s), look: holdAt(3) }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks >= 3);
      await a.goal(about("pause", id));
      await Bun.sleep(1100);
      await a.goal(about("status", id));
      await a.goal(about("resume", id));
    },
    says: "GOAL_NOT_PAUSED",
  },
  {
    name: "is cancelled while the service thinks",
    goal: protect,
    play: () => attacked(),
    service: () => fixed({ silent: true }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks >= 2);
      await Bun.sleep(150);
      await a.goal(about("cancel", id));
    },
    says: "CANCELLED",
  },
  {
    name: "runs as a step of a sequence",
    who: ADMIN,
    goal: follow,
    play: guide,
    drive: async (a) => {
      const begin = {
        action: "start",
        agent: "Ann",
        request_id: "step",
        goal: follow,
      };
      await a.tool(
        "sequence",
        {
          steps: [
            { tool: "agent_goal", arguments: begin, wait_time: 1 },
            { tool: "agent_goal", arguments: { action: "list" } },
            { tool: "agent_goal", type: "list" },
            {
              tool: "agent_goal",
              arguments: { ...begin, goal: { ...follow, distance: 5 } },
              on_error: "continue",
            },
            { tool: "agent", arguments: { action: "jump", agent: "Ann" } },
          ],
        },
        ADMIN
      );
      await a.tool(
        "sequence",
        { steps: [{ tool: "agent_goal", arguments: { action: "nope" } }] },
        ADMIN
      );
      await a.tool(
        "sequence",
        {
          steps: [{ tool: "agent_goal", arguments: { ...begin, goal: farm } }],
        },
        ADMIN
      );
    },
    says: "Sequence",
  },
];

// ── Lost connections and restarts ──────────────────────────────────────────

export const lost: Scene[] = [
  {
    name: "a simple goal loses its connection during a look",
    goal: follow,
    play: () =>
      guide(9, { look: (_s, n) => (n === 3 ? { drop: true } : undefined) }),
    says: "CONTROLLER_UNAVAILABLE",
  },
  {
    name: "a guardian looks again after a lost connection",
    goal: protect,
    play: () => ({
      setup: (s) => armed(s),
      look: both(
        (_s, n) => (n === 4 ? { drop: true } : undefined),
        endAfter(8)
      ),
    }),
    says: "PROTECTION_REVOKED",
  },
  {
    name: "a guardian loses its connection in a fight",
    goal: protect,
    play: () =>
      attacked({
        task: (s, { input }) =>
          input.behavior?.kind === "engage" && s.acts > 1
            ? { drop: true }
            : undefined,
      }),
    service: () => choose("attacker"),
    says: "needs_plan",
  },
  {
    name: "a persistent guardian goes on after a lost connection",
    goal: lasting,
    more: long,
    play: () => ({
      setup: (s) => armed(s),
      look: both((_s, n) => (n === 4 ? { drop: true } : undefined), holdAt(9)),
    }),
    drive: cancelOnce((s) => s.looks >= 9),
    says: "cancelled",
  },
  {
    name: "a hunter loses its order",
    goal: hunt,
    play: () =>
      chase(3.5, undefined, {
        order: (_s, config) => (config ? { drop: true } : undefined),
      }),
    says: "Pack disconnected",
  },
  {
    name: "the handoff is lost",
    goal: follow,
    play: () =>
      guide(9, {
        task: (_s, { op }) => (op === "delegate" ? { drop: true } : undefined),
      }),
    drive: async (a) => {
      await a.start();
      await a.goal({ action: "list" });
      await a.start();
    },
    says: "HANDOFF_RESULT_UNKNOWN",
  },
  {
    name: "the first question about the player is lost",
    goal: follow,
    play: () =>
      guide(9, {
        task: (_s, { input }) =>
          input.action === "status" ? { drop: true } : undefined,
      }),
    drive: async (a) => {
      await a.start();
      await a.goal({ action: "list" });
    },
    says: "GOAL_START_UNAVAILABLE",
  },
  {
    name: "the pack gives the player to nobody for a while",
    goal: follow,
    play: () => guide(12),
    drive: async (a) => {
      const id = await a.start();
      a.expireLeases();
      await a.ended(id);
    },
    says: "agent_goal",
  },
  {
    name: "the world starts again under a simple goal",
    who: ADMIN,
    goal: follow,
    play: () =>
      endless({
        look: (s, n) =>
          n === 3 && s.orders === 0 ? { silent: true } : undefined,
      }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks >= 3);
      a.stage.orders = 1;
      await a.restartWorld();
      await a.ended(id);
    },
    says: "CONTROLLER_UNAVAILABLE",
  },
  {
    name: "the bridge forgets its goals when it starts again",
    who: ADMIN,
    goal: lasting,
    more: long,
    play: () => ({
      setup: (s) => armed(s),
      look: (_s, n) => (n === 4 || n >= 7 ? { silent: true } : undefined),
    }),
    drive: async (a) => {
      const id = await a.start();
      await a.until((s) => s.looks >= 4);
      await a.restartBridge();
      await a.goal(about("status", id));
      await a.goal({ action: "list" });
      const next = await a.start({ request_id: "new" });
      await a.until((s) => s.looks >= 7);
      await a.goal(about("cancel", next));
    },
    says: "GOAL_NOT_FOUND",
  },
];

/** For a pack that stays away for a while after it was lost. */
export const absent: Scene[] = [
  {
    name: "a persistent guardian waits for its world",
    goal: lasting,
    more: long,
    play: () => ({
      setup: (s) => armed(s),
      look: both((_s, n) => (n === 4 ? { drop: true } : undefined), holdAt(9)),
    }),
    drive: cancelOnce((s) => s.looks >= 9),
    says: '"last_reason":"WORLD_UNAVAILABLE"',
  },
  ...(["pause", "cancel"] as const).flatMap((action) =>
    [protect, follow].map((goal): Scene => ({
      name: `${action}s a ${goal.type} goal without a world`,
      // Nobody can free a player of a world that is gone, and it counts for the quota.
      who: ADMIN,
      goal,
      play: () => ({
        setup: (s) => {
          armed(s);
          s.visible.push(guideAt(400));
        },
        look: holdAt(3),
      }),
      drive: async (a) => {
        const id = await a.start();
        await a.until((s) => s.looks >= 3);
        await a.drop();
        // The look has failed by then, and the goal waits before it tries again.
        await Bun.sleep(30);
        await a.goal(about(action, id));
        await a.goal(about("status", id));
        await Bun.sleep(1200);
      },
      says:
        goal === follow
          ? "CONTROLLER_UNAVAILABLE"
          : `"state":"${action === "pause" ? "paused" : "cancelled"}"`,
    }))
  ),
];

// ── Random fights ──────────────────────────────────────────────────────────

/** A fight that a seed decides: what happens at which look, what becomes of actions and what the
 * service says. */
export function randomScene(seed: number, mark = "Ann"): Scene {
  const at = (n: number, salt: number) =>
    random(seed * 7919 + n * 104_729 + salt)();
  const pickOf = <T>(list: readonly T[], x: number): T =>
    list[Math.floor(x * list.length)]!;
  const hunts = at(0, 1) < 0.4;
  const last = 8 + Math.floor(at(0, 2) * 14);
  const kinds = ["wolf", "zombie", "skeleton", "player"] as const;
  const items = [
    ...kit(),
    item(4, "stone_axe", "melee", { durability: 0.4 } as never),
    item(5, "golden_apple", "regeneration"),
    item(6, "bread", "food", { count: 3 }),
    item(20, "diamond_sword", "melee"),
  ];
  const place = (n: number, salt: number) =>
    point(
      Math.round((at(n, salt) - 0.5) * 24) / 2 + 0.25,
      64 + (at(n, salt + 1) < 0.1 ? 3 : 0),
      Math.round((at(n, salt + 2) - 0.3) * 24) / 2
    );
  const look: NonNullable<Play["look"]> = (s, n) => {
    const x = at(n, 3);
    s.health = x < 0.25 ? 2 + Math.floor(at(n, 4) * 18) : s.health;
    s.hunger = at(n, 5) < 0.2 ? 8 : 20;
    s.onGround = at(n, 6) > 0.12;
    s.shield = at(0, 7) < 0.5;
    s.slots = items.filter((_, i) => at(Math.floor(n / 4), 20 + i) < 0.6);
    s.steps = {
      forward: at(n, 8) > 0.1,
      backward: at(n, 9) > 0.2,
      left: at(n, 10) > 0.3,
      right: at(n, 11) > 0.3,
    };
    if (at(n, 12) < 0.4 || n === 1) {
      s.visible = [];
      if (at(n, 13) < 0.85 || n === 1)
        s.visible.push(
          hunts
            ? { ...ann(0), name: mark, position: place(n, 30) }
            : { ...wardAt(0), position: place(n, 33) }
        );
      for (let i = 0; i < 3; i++)
        if (at(n, 40 + i) < 0.4)
          s.visible.push(
            seen(`m${i}`, pickOf(kinds, at(0, 50 + i)), place(n, 60 + 5 * i), {
              health: 4 + i,
            })
          );
    }
    if (at(n, 14) < 0.35) {
      const who = `m${Math.floor(at(n, 15) * 3)}`;
      const victim = hunts || at(n, 16) < 0.5 ? s.me : "ward";
      s.events = [
        ...s.events,
        hit(`e${n}`, s, victim, at(n, 17) < 0.9 ? who : undefined, {
          damage: 1 + Math.floor(at(n, 18) * 4),
        }),
      ].slice(-6);
      s.ward.observed_damage += victim === "ward" ? 2 : 0;
      s.hunted.observed_self_damage += victim === "ward" ? 0 : 2;
    }
    const threats =
      at(n, 19) < 0.3
        ? [threat("m0", s, { urgency: at(n, 90) < 0.7 ? "high" : "watch" })]
        : [];
    s.ward.incoming = s.hunted.incoming = {
      tick: s.tick,
      complete: false,
      threats,
    };
    const known = s.visible.find((e) => e.entity_id === "ward");
    if (known)
      s.ward.tracking = {
        state: "tracking",
        last_seen_tick: s.tick,
        last_seen_position: { ...known.position },
        reacquisitions: 0,
      };
    if (s.navigation && at(n, 91) < 0.3)
      s.navigation["state"] = pickOf(
        ["walking", "holding", "blocked", "routing"],
        at(n, 92)
      );
    return n === last
      ? endAfter(last, "ORDER_REVOKED")(s, n)
      : at(n, 93) < 0.05
        ? { statusCode: -1, statusMessage: "PACK_TASK_TIMEOUT" }
        : undefined;
  };
  const reasons = [
    "DEFENSE_ATTACKER_NOT_VISIBLE",
    "HUNT_TARGET_NOT_VISIBLE",
    "BOW_AIM_LOST",
    "ITEM_CHANGED",
    "NO_ROUTE",
  ];
  return {
    name: `random ${seed}`,
    mark,
    who: at(0, 100) < 0.3 ? ADMIN : TEAM,
    goal: hunts
      ? {
          ...hunt,
          players: [mark],
          until: "limit",
          allow_retaliation: pickOf(
            ["none", "mobs", "mobs_and_players"],
            at(0, 101)
          ),
          ...(at(0, 102) < 0.5
            ? { arena: { center: { x: 0, y: 64, z: 0 }, radius: 9 } }
            : {}),
        }
      : {
          ...protect,
          follow_distance: 2 + Math.floor(at(0, 103) * 5),
          max_chase_distance: 8,
          defensive_movement: at(0, 104) < 0.5,
          allow_player_retaliation: at(0, 105) < 0.5,
        },
    play: () => ({
      setup: (s) => {
        if (hunts) {
          quarry(s);
          s.hunted.quarry[0]!.name = mark;
        } else s.ward.player_name = mark;
      },
      look,
      act: (_s, input, n) => {
        const kind = input.behavior?.kind;
        if (!kind || kind === "escort") return undefined;
        if (at(n, 200) < 0.2)
          return { ms: 0, reason: pickOf(reasons, at(n, 201)) };
        return at(n, 202) < 0.2
          ? {
              ms: 0,
              evidence: {
                strikes: 0,
                distance_moved: 0,
                outcome: "timeout",
                escape_completed: false,
                shield_hold_ticks: 1,
              },
            }
          : undefined;
      },
    }),
    service:
      () =>
      ({ n, questions }) => {
        const x = at(n, 300);
        if (x < 0.05) return { status: pickOf([429, 500, 503], at(n, 301)) };
        const pick: Record<string, string> = {};
        Object.entries(questions).forEach(([id, { criteria }], i) => {
          pick[id] = pickOf(Object.keys(criteria), at(n, 310 + i));
        });
        return { pick, tokens: Math.floor(at(n, 302) * 900) };
      },
    says: "needs_plan",
  };
}

// ── Many at once ───────────────────────────────────────────────────────────

/** Goals of an administrator that stand still from their first look on. */
export const stuck = (name: string): Scene => ({
  name,
  who: ADMIN,
  goal: follow,
  play: () => endless({ look: holdAt(1) }),
  says: "CANCELLED",
});
/** A guardian whose time ends while it looks. */
export const timeOver = (i: number): Scene => ({
  name: `ends when its time is over in a look ${i}`,
  who: ADMIN,
  goal: protect,
  more: { limits: { duration_ms: 1000 + 7 * i } },
  play: () => ({ setup: (s) => armed(s), look: holdAt(3) }),
  says: '"duration_ms":1',
});
/** A fight whose service never answers, or whose pack does not. */
export const stalled = (mark: string, by: "service" | "pack"): Scene => ({
  name: `is stalled by the ${by}`,
  mark,
  goal: { ...lasting },
  more: long,
  play: () => {
    const plain =
      by === "service"
        ? attacked()
        : attacked({ look: both(biteAt(2), holdAt(4)) });
    return {
      ...plain,
      setup: (s) => {
        armed(s);
        s.ward.player_name = mark;
      },
    };
  },
  service: () =>
    by === "service" ? fixed({ silent: true }) : choose("attacker"),
  drive: async (a) => {
    const id = await a.start();
    await Bun.sleep(4000);
    await a.goal(about("cancel", id));
  },
  says: "CANCELLED",
});

export type { Json };
