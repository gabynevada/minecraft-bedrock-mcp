/** What happens in the scenes of embodied-service.ts. */
import {
  block,
  body,
  FLOOR,
  type Play,
  quiet,
  type Stage,
  type View,
} from "./embodied-stage.js";
import type { Answered } from "./jev-service.js";
import { randomScene as randomView } from "./player-world.js";
import { type JsonObject, random } from "./two-bridges.js";

/** What the service hears about: the n-th question of a character and what it may choose. */
export interface Asked {
  n: number;
  options: string[];
  state: JsonObject;
}
export type Service = (q: Asked) => Answered & { late?: number };

/** What a scene can do. Every result is compared. */
export interface Actor {
  /** The ID of its character, once there is one. */
  agent: string;
  readonly name: string;
  readonly stage: Stage;
  /** Calls `embodied_agent`. The word AGENT stands for the character's ID. */
  tool(args: JsonObject, who?: "team"): Promise<JsonObject>;
  start(more?: JsonObject): Promise<JsonObject>;
  /** Waits until the run is over, and notes how it ended. */
  ended(): Promise<JsonObject>;
  /** Calls the tool and hangs up once something has happened. */
  leave(args: JsonObject, when: () => boolean, ms?: number): Promise<void>;
  until(done: () => boolean): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** How many questions the service has heard. */
  asked(): number;
  drop(): Promise<void>;
  restartWorld(): Promise<void>;
  restartBridge(): Promise<void>;
  /** Calls the `agent` tool as an administrator. */
  other(args: JsonObject): Promise<JsonObject>;
  /** Replaces the file of the character. */
  memory(text: string): void;
}

export interface EmbodiedScene {
  name: string;
  plan?: JsonObject;
  play?: Play;
  service?: Service;
  /** Whether the tool makes the character itself. */
  isNew?: boolean;
  /** Whether the number of looks depends on time. Only what follows from them is then left out. */
  drive?: (a: Actor) => Promise<void>;
  /** A text that TypeScript must say, so that the scene is about what its name says. */
  says: string;
}

const pick = (action: string): Answered => ({ pick: { action } });
/** Chooses the first of these that is offered. */
const prefer =
  (...names: string[]): Service =>
  ({ options }) =>
    pick(names.find((n) => options.includes(n)) ?? options[0]!);
const slow =
  (ms: number, then: Service): Service =>
  (q) => ({ ...then(q), late: ms });
/** Looks at nothing between a question and its answer, so that time decides nothing. */
const CALM = { self_defense: false } as const;
const EXPLORE = { ...CALM, objective: "explore", max_actions: 3 } as const;
const scan = prefer("scan_left");
/** A step is only taken after another look. */
const walk = prefer("advance");
const see =
  (scene: JsonObject, health?: number): NonNullable<Play["view"]> =>
  () => ({
    scene: quiet(scene),
    ...(health === undefined ? {} : { health }),
  });
const items = (...types: string[]): JsonObject => ({
  selected_slot: 0,
  slots: types.map((type, slot) => ({
    slot,
    type: `minecraft:${type}`,
    count: 8,
    fingerprint: `fp-secret-${slot}`,
  })),
});
const zombie = (distance: number): JsonObject => ({
  visible: [body("zombie", distance)],
  crosshair_entity: {
    type: "zombie",
    distance,
    in_reach: distance <= 3,
    entity_id: "-77709",
  },
});

// ── Runs ───────────────────────────────────────────────────────────────────

export const usual: EmbodiedScene[] = [
  {
    name: "explores until its actions are spent",
    plan: EXPLORE,
    service: prefer("advance", "scan_left"),
    says: '"reason":"CONTROL_LIMIT"',
  },
  {
    name: "asks more than a hundred times",
    plan: { ...EXPLORE, max_actions: 120, max_model_calls: 200 },
    service: scan,
    says: '"model_calls":120',
  },
  {
    name: "its time ends in an action",
    plan: { ...EXPLORE, duration_ms: 400 },
    play: { act: () => ({ ms: 700 }) },
    service: scan,
    says: '"actions":1,"decisions":1',
  },
  {
    name: "its time ends in a look that confirms an action",
    plan: { ...EXPLORE, duration_ms: 1500 },
    play: {
      reply: (kind, n) =>
        kind === "look" && n === 4
          ? { before: () => Bun.sleep(2000) }
          : undefined,
    },
    // Its receipt has no view.
    service: prefer("jump"),
    says: '"reason":"CONTROL_LIMIT"',
  },
  {
    name: "strikes a zombie without asking",
    plan: { max_actions: 3 },
    play: {
      view: () => ({
        scene: quiet({ ...zombie(2), inventory: items("iron_sword") }),
      }),
      act: (_n, input) => (input.action === "attack" ? { ms: 10 } : undefined),
    },
    service: scan,
    says: '"attack_attempts":3',
  },
  {
    name: "turns away when it is weak",
    plan: { max_actions: 6 },
    play: {
      view: (n) => ({
        health: 4,
        scene: quiet(n % 3 === 1 ? zombie(4) : {}),
      }),
    },
    service: scan,
    says: '"retreat_turns":',
  },
  {
    name: "follows somebody as a role",
    plan: {
      ...CALM,
      mode: "role",
      intent: "Stay with Ann",
      players: ["Ann"],
      max_actions: 6,
    },
    play: {
      view: (n) => ({
        scene: quiet({
          visible: n < 9 ? [body("player", 12 - n, 0, "Ann")] : [],
        }),
      }),
    },
    service: prefer("follow_group", "search_players"),
    says: '"role":{"strategy":',
  },
  {
    name: "finds a player and is done",
    plan: { ...CALM, intent: "Find Ann" },
    play: { view: see({ visible: [body("player", 6, 20, "Ann")] }) },
    service: prefer("confirm_found"),
    says: '"found_player":"Ann"',
  },
  {
    name: "gathers a log",
    plan: { ...CALM, objective: "gather", allow_mining: true },
    play: {
      view: (_n, stage) => ({
        scene: quiet(
          stage.acts > 0
            ? { inventory: items("oak_log") }
            : { crosshair: block("oak_log", 3, { x: 0.5, y: 0.5, z: 0 }) }
        ),
      }),
      act: () => ({ ms: 20 }),
    },
    service: prefer("gather"),
    says: '"reason":"OBJECTIVE_VERIFIED"',
  },
  {
    name: "crafts and eats for an intent",
    plan: { ...CALM, intent: "Eat, then craft planks", max_actions: 5 },
    play: {
      view: (n) => ({
        scene: quiet({
          hunger: n < 4 ? 12 : 20,
          inventory: items("bread", n < 6 ? "oak_log" : "oak_planks"),
        }),
      }),
    },
    service: prefer("eat", "craft_oak_planks", "finish_task"),
    says: '"milestones":["ate"',
  },
  {
    name: "talks when it may",
    plan: {
      intent: "Find Ann",
      permissions: { chat: true, combat: false },
      max_actions: 3,
    },
    service: prefer("ask_group", "listen"),
    says: '"recent_goals":["find"',
  },
  {
    name: "asks with a picture at a door",
    plan: {
      intent: "Go through the door",
      vision: "auto",
      permissions: { doors: true, combat: false },
      max_actions: 2,
    },
    play: {
      view: see({
        blocks: [
          ...FLOOR,
          block("oak_door", 2, {
            states: { open_bit: false },
            panel_clearance: 0.5,
          }),
        ],
        crosshair: block("oak_door", 2, {
          states: { open_bit: false },
          x: 0.5,
          y: 0.5,
          z: 0,
        }),
      }),
    },
    service: prefer("open_door", "scan_left"),
    says: '"vision_requests":1',
  },
  {
    name: "asks the planner for help",
    plan: EXPLORE,
    service: prefer("request_plan"),
    says: "PLANNER_REQUESTED",
  },
  {
    name: "may not ask at all",
    plan: { ...EXPLORE, max_model_calls: 0 },
    says: "MODEL_CALL_LIMIT",
  },
  {
    name: "spends its questions",
    plan: { ...EXPLORE, max_actions: 50, max_model_calls: 2 },
    service: scan,
    says: "MODEL_CALL_LIMIT",
  },
  {
    name: "gives up after refused actions",
    plan: EXPLORE,
    play: { act: () => ({ ms: 10, reason: "OUT_OF_REACH" }) },
    service: scan,
    says: "ACTION_UNVERIFIED",
  },
  {
    name: "dies",
    plan: { ...EXPLORE, max_actions: 9 },
    play: {
      reply: (kind, n) =>
        kind === "look" && n === 4
          ? { statusCode: -1, statusMessage: "DEAD" }
          : undefined,
    },
    service: walk,
    says: "CHARACTER_NOT_ALIVE",
  },
  {
    name: "looks around while the service thinks",
    plan: { objective: "explore", self_defense: true, max_actions: 1 },
    play: {
      reply: (kind, n) =>
        kind === "look" && n === 3
          ? { before: () => Bun.sleep(150) }
          : undefined,
    },
    service: slow(150, scan),
    says: '"perception_polls":1,"reused_observations":1',
  },
  {
    name: "drops a question when a zombie comes",
    plan: { objective: "explore", self_defense: true, max_actions: 1 },
    play: { view: (n) => ({ scene: quiet(n > 2 ? zombie(2) : {}) }) },
    service: slow(900, scan),
    says: '"preemptions":1',
  },
];

/** Its end is a race. See `lastQuestion` in embodied-service.ts. */
export const timeOver: EmbodiedScene = {
  name: "its time ends in a question",
  plan: { ...EXPLORE, duration_ms: 700 },
  service: slow(3000, scan),
  says: '"actions":0,"decisions":0,"model_calls":1',
};

// ── The service in trouble ─────────────────────────────────────────────────

const troubled = (
  name: string,
  answer: Service,
  says: string
): EmbodiedScene => ({
  name: `the service ${name}`,
  plan: EXPLORE,
  service: answer,
  says,
});
export const troubles: EmbodiedScene[] = [
  troubled("is too slow", slow(4000, scan), "JEV_TIMEOUT"),
  troubled("never answers", () => ({ silent: true }), "JEV_TIMEOUT"),
  troubled(
    "fails twice and then works",
    (q) => (q.n < 3 ? { status: 503 } : scan(q)),
    "CONTROL_LIMIT"
  ),
  troubled("is overloaded", () => ({ status: 529 }), "JEV_OVERLOADED"),
  troubled("limits the rate", () => ({ status: 429 }), "JEV_RATE_LIMITED"),
  troubled("does not know the key", () => ({ status: 401 }), "JEV_AUTH_ERROR"),
  troubled(
    "refuses the question",
    () => ({ status: 400 }),
    "JEV_REQUEST_REJECTED"
  ),
  troubled("answers nonsense", () => ({ body: "{}" }), "JEV_"),
  troubled("chooses what was not offered", () => pick("nonsense"), "JEV_"),
  {
    name: "a slow look leaves little time for the answer",
    plan: { ...EXPLORE, max_actions: 1 },
    play: {
      reply: (kind) =>
        kind === "look" ? { before: () => Bun.sleep(600) } : undefined,
    },
    service: slow(2000, scan),
    says: "JEV_STALE",
  },
];

// ── Administrators ─────────────────────────────────────────────────────────

const RUN = { ...EXPLORE, max_actions: 500 };
const about = (action: string): JsonObject => ({ action, agent_id: "AGENT" });
/** A run whose first question stays open. */
const waiting: Pick<EmbodiedScene, "plan" | "service"> = {
  plan: { ...RUN, max_model_calls: 9 },
  service: slow(1000, scan),
};
/** One whose first action takes long. */
const busy: Pick<EmbodiedScene, "plan" | "service" | "play"> = {
  plan: RUN,
  service: prefer("listen"),
  play: { act: (n) => (n === 1 ? { ms: 700 } : undefined) },
};
/** One whose third look takes long. */
const staring: Pick<EmbodiedScene, "plan" | "service" | "play"> = {
  plan: RUN,
  service: walk,
  play: {
    reply: (kind, n) =>
      kind === "look" && n === 4 ? { before: () => Bun.sleep(700) } : undefined,
  },
};

export const calls: EmbodiedScene[] = [
  {
    name: "wrong arguments",
    drive: async (a) => {
      for (const args of [
        {},
        { action: "fly" },
        { action: "start" },
        { action: "start", agent_id: "Ann" },
        { action: "start", agent_id: "AGENT", objective: "shelter" },
        { action: "start", agent_id: "AGENT", mode: "role" },
        { action: "start", agent_id: "AGENT", max_actions: 1001 },
        { action: "start", agent_id: "AGENT", plan: {} },
        { action: "start", agent_id: "AGENT", request_id: "a b" },
        { action: "create", name: "a b" },
        { action: "create", name: "Pip", agent_id: "AGENT" },
        { action: "intent", agent_id: "AGENT" },
        { action: "list", agent_id: "AGENT" },
        { action: "stop", agent_id: "AGENT", force: true },
      ])
        await a.tool(args);
    },
    says: '"invalid":true',
  },
  {
    name: "a character that nobody plays",
    drive: async (a) => {
      for (const action of [
        "status",
        "observe",
        "pause",
        "resume",
        "stop",
        "remove",
      ])
        await a.tool(about(action));
      await a.tool({ ...about("objective"), objective: "explore" });
      await a.tool({ ...about("intent"), intent: "Rest" });
      await a.tool({ action: "list" });
      await a.tool({ ...EXPLORE, action: "start", agent_id: "agent_none_a" });
      await a.tool({ action: "list" }, "team");
    },
    says: "EMBODIED_AGENT_NOT_FOUND",
  },
  {
    name: "calls about a run that is over",
    plan: { ...EXPLORE, max_actions: 1 },
    service: scan,
    drive: async (a) => {
      await a.start();
      await a.ended();
      for (const action of ["pause", "resume", "observe", "stop", "status"])
        await a.tool(about(action));
      await a.start({ objective: "survive", max_actions: 1 });
      await a.ended();
      await a.tool(about("remove"));
      await a.tool(about("status"));
      await a.start();
    },
    says: "NOT_RUNNING",
  },
  {
    name: "calls about a run that goes on",
    ...waiting,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.asked() === 1);
      await a.start();
      await a.tool(about("status"));
      await a.tool({ action: "list" });
      await a.tool(about("observe"));
      await a.tool(about("stop"));
      await a.tool(about("stop"));
    },
    says: "ALREADY_RUNNING",
  },
  {
    name: "another plan replaces a run",
    ...waiting,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.asked() === 1);
      await a.tool({
        ...about("objective"),
        ...EXPLORE,
        max_model_calls: 0,
      });
      await a.ended();
      await a.tool({
        ...about("intent"),
        ...CALM,
        intent: " Rest ",
        max_model_calls: 0,
      });
      await a.ended();
    },
    says: '"intent":"Rest"',
  },
  {
    name: "the same request again",
    plan: { ...EXPLORE, max_actions: 1 },
    service: scan,
    drive: async (a) => {
      const [x, y] = [
        a.start({ request_id: "R" }),
        a.sleep(1).then(() => a.start({ request_id: "R" })),
      ];
      await Promise.all([x, y]);
      await a.ended();
      await a.start({ request_id: "R" });
      await a.start({ request_id: "R", max_actions: 2 });
      await a.start({ request_id: "R2", max_model_calls: 0 });
      await a.ended();
    },
    says: "REQUEST_ID_CONFLICT",
  },
  {
    name: "makes a character and plays it",
    isNew: true,
    plan: EXPLORE,
    service: scan,
    drive: async (a) => {
      const made = await a.tool({
        ...EXPLORE,
        action: "create",
        name: a.name,
        request_id: "make",
      });
      a.agent = (made["data"] as JsonObject)["agent_id"] as string;
      await a.ended();
      await a.tool({ ...EXPLORE, action: "create", name: a.name });
      await a.tool(about("remove"));
    },
    says: '"memory_removed":true',
  },
  {
    name: "makes a character that dies at once",
    isNew: true,
    play: {
      reply: (kind) =>
        kind === "look" ? { statusCode: -1, statusMessage: "DEAD" } : undefined,
    },
    drive: async (a) => {
      const made = await a.tool({ ...EXPLORE, action: "create", name: a.name });
      a.agent = (made["data"] as JsonObject)["agent_id"] as string;
      await a.tool(about("status"));
    },
    says: '"created":true',
  },
  {
    name: "a character of somebody else",
    plan: EXPLORE,
    drive: async (a) => {
      await a.other({ action: "stop", agent: a.name });
      await a.start();
      await a.other({ action: "release" });
      await a.start({ max_model_calls: 0 });
      await a.ended();
    },
    says: "CONTROL_IN_USE",
  },
  {
    name: "pauses during a question",
    ...waiting,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.asked() === 1);
      await a.tool(about("pause"));
      await a.tool(about("pause"));
      await a.tool(about("status"));
      await a.sleep(300);
      await a.tool(about("resume"));
      await a.tool(about("resume"));
      await a.until(() => a.asked() === 2);
      await a.tool(about("stop"));
    },
    says: '"state":"paused"',
  },
  {
    name: "pauses during an action",
    ...busy,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.stage.acts === 1);
      await a.tool(about("pause"));
      await a.tool(about("stop"));
    },
    says: '"state":"paused"',
  },
  {
    name: "pauses during a look",
    ...staring,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.stage.looks === 4);
      await a.tool(about("pause"));
      await a.tool(about("stop"));
    },
    says: '"state":"paused"',
  },
  {
    name: "its time ends in a pause",
    ...waiting,
    plan: { ...RUN, duration_ms: 1200 },
    drive: async (a) => {
      await a.start();
      await a.until(() => a.asked() === 1);
      await a.tool(about("pause"));
      await a.ended();
      await a.tool(about("resume"));
    },
    says: '"reason":"CONTROL_LIMIT"',
  },
  {
    name: "stops during an action",
    ...busy,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.stage.acts === 1);
      await a.tool(about("stop"));
      await a.start({ max_model_calls: 0 });
      await a.ended();
    },
    says: '"reason":"CANCELLED"',
  },
  {
    name: "stops during a look",
    ...staring,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.stage.looks === 4);
      await a.tool(about("stop"));
      await a.start({ max_model_calls: 0 });
      await a.ended();
    },
    says: '"reason":"CANCELLED"',
  },
  {
    name: "calls at once exclude each other",
    ...busy,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.stage.acts === 1);
      const first = a.tool(about("stop"));
      await a.sleep(150);
      await a.tool(about("pause"));
      await a.tool(about("remove"));
      await a.start();
      await a.tool(about("status"));
      await first;
    },
    says: "EMBODIED_AGENT_BUSY",
  },
  {
    name: "removes a character in the middle of a run",
    ...waiting,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.asked() === 1);
      await a.tool(about("remove"));
      await a.tool({ action: "list" });
    },
    says: '"removed":true',
  },
  {
    name: "a damaged memory",
    plan: { ...EXPLORE, max_model_calls: 0 },
    drive: async (a) => {
      a.memory('{"version":1,');
      await a.start();
      a.memory(
        '{"version":1,"episodes":[{"at":5,"skill":"advance","result":"unknown"}],"sightings":[],"conversations":[],"experience":[]}'
      );
      await a.start();
      a.memory(
        '{"version":1,"episodes":[],"sightings":[],"conversations":[],"experience":[]}'
      );
      await a.start();
      await a.ended();
    },
    says: "PLAYER_MEMORY_UNREADABLE",
  },
  {
    name: "hangs up while a run begins",
    ...waiting,
    play: {
      reply: (kind) =>
        kind === "claim" ? { before: () => Bun.sleep(300) } : undefined,
    },
    drive: async (a) => {
      await a.leave(
        { ...waiting.plan, action: "start", agent_id: "AGENT" },
        () => a.stage.claims === 1,
        100
      );
      await a.until(() => a.asked() === 1);
      await a.tool(about("stop"));
    },
    says: '"how":"left"',
  },
  {
    name: "hangs up during a look",
    ...staring,
    drive: async (a) => {
      await a.start({ max_model_calls: 0 });
      await a.ended();
      await a.tool(about("observe"));
      // The fourth look is the slow one.
      await a.leave(about("observe"), () => a.stage.looks === 4, 100);
      await a.tool(about("observe"));
    },
    says: '"how":"left"',
  },
  {
    name: "hangs up while it waits for a stop",
    ...busy,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.stage.acts === 1);
      await a.leave(about("stop"), () => true, 100);
      await a.ended();
    },
    says: '"reason":"CANCELLED"',
  },
];

// ── Losses ─────────────────────────────────────────────────────────────────

export const losses: EmbodiedScene[] = [
  {
    name: "loses the connection during a question",
    ...waiting,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.asked() === 1);
      await a.drop();
      await a.ended();
      await a.start({ max_model_calls: 0 });
      await a.ended();
    },
    says: '"reason":"CANCELLED"',
  },
  {
    name: "loses the connection during an action",
    ...busy,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.stage.acts === 1);
      await a.sleep(100);
      await a.drop();
      await a.ended();
      await a.start();
    },
    says: "RESULT_UNKNOWN",
  },
  {
    name: "loses the connection in a pause",
    ...waiting,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.asked() === 1);
      await a.tool(about("pause"));
      await a.drop();
      await a.ended();
      await a.tool(about("resume"));
    },
    says: "NOT_RUNNING",
  },
  {
    name: "the answer to an action gets lost",
    plan: EXPLORE,
    play: {
      reply: (kind, n) =>
        kind === "act" && n === 2 ? { drop: true } : undefined,
    },
    service: scan,
    says: "RESULT_UNKNOWN",
  },
  {
    name: "the answer to the claim gets lost",
    plan: EXPLORE,
    play: {
      reply: (kind) => (kind === "claim" ? { drop: true } : undefined),
    },
    drive: async (a) => {
      await a.start();
      await a.tool(about("status"));
    },
    says: "HANDOFF_RESULT_UNKNOWN",
  },
  {
    name: "the world starts again without the character",
    ...waiting,
    drive: async (a) => {
      await a.start();
      await a.until(() => a.asked() === 1);
      await a.restartWorld();
      await a.ended();
      await a.start();
      await a.tool(about("observe"));
      await a.tool(about("remove"));
    },
    says: "PLAYER_UNAVAILABLE",
  },
  {
    name: "the bridge starts again and remembers",
    plan: { ...EXPLORE, max_actions: 2 },
    service: scan,
    drive: async (a) => {
      await a.start();
      await a.ended();
      await a.restartBridge();
      await a.tool(about("status"));
      await a.start();
      await a.ended();
    },
    says: "EMBODIED_AGENT_NOT_FOUND",
  },
];

// ── Random runs ────────────────────────────────────────────────────────────

/** A run in which everything is odd, the same for the same number. */
export function randomRun(seed: number): EmbodiedScene {
  const next = random(seed);
  const chance = (percent: number) => next() * 100 < percent;
  const of = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const isRole = chance(35);
  const objective = isRole
    ? undefined
    : of(["survive", "explore", "gather", "craft", undefined, undefined]);
  const plan: JsonObject = {
    ...(isRole ? { mode: "role" } : {}),
    ...(objective
      ? { objective }
      : { intent: of(["Find Quin", "Stay with Quin and Zed", "Build"]) }),
    self_defense: chance(50),
    ...(chance(40) ? { proactive_reposition: true } : {}),
    ...(chance(60) ? { allow_mining: true, allow_doors: true } : {}),
    ...(chance(40) ? { allow_building: true, allow_interact: true } : {}),
    ...(chance(40) ? { cooperate: true } : {}),
    max_actions: 2 + Math.floor(next() * 8),
    max_model_calls: of([3, 30, 30]),
  };
  const [views, picks, ends] = [next(), next(), next()].map((x) =>
    Math.floor(x * 1e9)
  ) as [number, number, number];
  const weak = chance(15);
  const mobs = chance(30);
  return {
    name: `random run ${seed}`,
    plan,
    play: {
      view: (n): View => {
        const r = random(views + Math.ceil(n / 4) * 97);
        const scene = randomView(r, 8);
        return {
          health: weak ? 5 : 20,
          scene: {
            ...scene,
            ...(n % 3 === 0 && mobs ? zombie(1 + (n % 5)) : {}),
            on_ground: true,
          },
        };
      },
      act: (n, input) =>
        random(ends + n)() < 0.12
          ? { ms: 10, reason: "OUT_OF_REACH" }
          : input.action === "attack" || input.action === "mine"
            ? { ms: 20 }
            : undefined,
    },
    service: ({ n, options }) =>
      pick(options[Math.floor(random(picks + n)() * options.length)]!),
    says: '"result":',
  };
}
