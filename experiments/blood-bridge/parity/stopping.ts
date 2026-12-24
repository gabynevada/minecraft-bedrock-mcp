/**
 * Compares how both bridges stop while goals and embodied runs are in the middle of something, without
 * Minecraft and without the real decision service.
 *
 *     bun parity/stopping.ts [--bridge=PATH] [--only=TEXT] [--verbose]
 *
 * In each case both bridges are told to stop at the same moment of the same play: during an action, a
 * look, a question, a wait or a claim, with a pack that answers, that keeps an answer to itself or that
 * is gone. The tasks that the pack gets about each character must be the same, in the same order. Every
 * character must be free afterwards, and both must take about as long.
 *
 * Which character comes first when several are let go at once is not compared, because each is served
 * by a thread of its own in Blood.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentInput, AgentTask } from "../../../src/agent/protocol.js";
import type { Task, TaskResult } from "../../../src/transport/pack-bridge.js";
import { ADMIN, both, type Side } from "./agent-bridges.js";
import type { Planned } from "./agent-world.js";
import { difference } from "./delivery.js";
import {
  choose,
  guarding,
  hunting,
  persistent,
  type Scene,
  type Service,
  simple,
  stuck,
} from "./goal-scenes.js";
import { GoalWorld, type Play, type Stage } from "./goal-world.js";
import { bridgeWithFakeService, withExecutable } from "./harness.js";
import { type FakeJev, type Question, reply } from "./jev-service.js";
import { call, type Lane, openLane, SECRETS, sideOf } from "./service-lanes.js";
import type { JsonObject, Reply } from "./two-bridges.js";

const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
const verbose = process.argv.includes("--verbose");
const temp = mkdtempSync(join(tmpdir(), "stopping-"));

const KNOWN: Record<string, string> = {
  lastPoll:
    "Both bridges give a pack up that has not polled for 15 seconds. TypeScript only looks every 5 seconds whether that is so, and thus waits for up to 20.",
};
const seenKnown = new Set<string>();
const note = (name: string) => void seenKnown.add(name);

// ── Who is in the middle of what ───────────────────────────────────────────

/** How far a character is. */
interface Progress {
  stage: Stage | undefined;
  /** Actions of the kind that this is about, from the moment when the pack knows of them. */
  acting: number;
  asked: number;
  claims: number;
  /** Looks of a character that the bridge plays. */
  looks: number;
}
interface Part {
  /** What the character does. */
  goal?: JsonObject;
  embodied?: JsonObject;
  play?: Play;
  service?: Service;
  /** What the pack answers instead of its usual reply, for the n-th task of a kind. */
  reply?: (task: AgentTask, n: number) => Reply | undefined;
  /** Whether the bridge stops before the call that starts this has an answer. */
  isPending?: true;
  /** Whether it is time to stop. */
  ready: (p: Progress) => boolean;
  /** What else happens before that. */
  before?: (side: Side, id: string) => Promise<void>;
  /** A text that the tasks of TypeScript must hold. */
  says?: string;
}
interface Case {
  name: string;
  parts: Part[];
  /** Milliseconds from the moment when all are ready to the stop. */
  wait?: number;
  /** What happens to the pack right before the stop. */
  pack?: (side: Side) => Promise<void>;
  /** Whether the pack never comes back, so that both wait until they notice. */
  isGone?: true;
  /** How long TypeScript takes at least, in milliseconds, so that the case is about what it says. */
  lasts?: number;
}

const SLOW = 1200;
const from = (list: Scene[], name: string): Scene => {
  const scene = list.find((s) => s.name === name);
  assert(scene, `no scene ${name}`);
  return scene;
};
/** A goal of goal-scenes.ts whose first action of a kind takes long, and stops in the middle of it. */
function acting(
  scene: Scene,
  kind: (input: AgentInput) => boolean = () => true,
  service = scene.service?.()
): Part {
  const play = scene.play();
  let begun = 0;
  return {
    goal: { goal: scene.goal, ...scene.more },
    play: {
      ...play,
      act: (s, input, n, m): Planned | void => {
        const usual = play.act?.(s, input, n, m);
        if (!kind(input) || begun++) return usual;
        return { ...usual, ms: SLOW };
      },
    },
    ...(service ? { service } : {}),
    ready: () => begun > 0,
  };
}
const kindOf = (kind: string) => (input: AgentInput) =>
  input.behavior?.kind === kind;
const goalOf = (scene: Scene, more: Omit<Part, "goal">): Part => ({
  goal: { goal: scene.goal, ...scene.more },
  play: scene.play(),
  ...(scene.service ? { service: scene.service() } : {}),
  ...more,
});
const silent: Service = () => ({ silent: true });
const explore = {
  self_defense: false,
  objective: "explore",
  max_actions: 500,
} as const;
const listen = choose("", "listen");
const follower = (): Scene => from(simple, "follows until near");
const fighter = (): Scene => from(guarding, "strikes back for the ward");
const watcher = (): Scene => from(guarding, "watches a calm ward");
/** Something whose claim to its character the pack answers late. */
const beginning = (goal?: JsonObject, embodied?: JsonObject): Part => ({
  ...(goal ? { goal: { goal }, play: {} } : {}),
  ...(embodied ? { embodied } : {}),
  isPending: true,
  reply: (task) =>
    task.op === "delegate" ? { before: () => Bun.sleep(700) } : undefined,
  ready: ({ claims }) => claims === 1,
});
const hunter = (): Scene => from(hunting, "pursues, strikes and kills one");

/** Plays count, so each side makes all of this anew. */
const cases = (): Case[] => [
  { name: "a follower walks", parts: [acting(follower())], lasts: 800 },
  {
    name: "a farmer harvests",
    parts: [acting(from(simple, "harvests and replants"))],
    lasts: 800,
  },
  {
    name: "a character backs away",
    parts: [acting(from(simple, "backs away"))],
    lasts: 800,
  },
  {
    name: "a guardian strikes",
    parts: [acting(fighter(), kindOf("engage"))],
    lasts: 800,
  },
  {
    name: "a guardian holds its shield up",
    parts: [
      acting(
        from(guarding, "holds its shield and uses the gap"),
        kindOf("brace"),
        choose("defend", "shield")
      ),
    ],
    lasts: 800,
  },
  {
    name: "a hunter pursues",
    parts: [acting(hunter(), kindOf("pursue"))],
    lasts: 800,
  },
  {
    name: "a hunter strikes",
    parts: [acting(hunter(), kindOf("engage"))],
    lasts: 800,
  },
  {
    name: "a persistent guardian respawns",
    parts: [
      acting(
        from(persistent, "respawns and restocks"),
        (input) => input.action === "respawn"
      ),
    ],
    lasts: 800,
  },
  {
    name: "a persistent guardian visits its chest",
    parts: [
      acting(from(persistent, "respawns and restocks"), kindOf("resupply")),
    ],
    lasts: 800,
  },
  {
    name: "an action fails after the stop",
    parts: [
      (() => {
        const part = acting(fighter(), kindOf("engage"));
        const play = part.play!;
        part.play = {
          ...play,
          act: (s, input, n, m) => {
            const planned = play.act!(s, input, n, m);
            return planned?.ms === SLOW
              ? { ...planned, reason: "TARGET_LOST" }
              : planned;
          },
        };
        return part;
      })(),
    ],
    lasts: 800,
  },
  {
    name: "a follower looks",
    parts: [
      goalOf(stuck("looks"), { ready: ({ stage }) => stage!.looks === 1 }),
    ],
  },
  {
    name: "a guardian looks",
    parts: [
      goalOf(fighter(), {
        reply: (task, n) =>
          task.op === "observe" && n === 3 ? { silent: true } : undefined,
        ready: ({ stage }) => stage!.looks >= 3,
      }),
    ],
  },
  {
    name: "a guardian asks",
    parts: [
      goalOf(fighter(), { service: silent, ready: ({ asked }) => asked === 1 }),
    ],
  },
  {
    name: "a hunter asks",
    parts: [
      goalOf(hunter(), { service: silent, ready: ({ asked }) => asked === 1 }),
    ],
  },
  {
    name: "a follower asks",
    parts: [
      goalOf(from(simple, "asks the service"), {
        service: silent,
        ready: ({ asked }) => asked === 1,
      }),
    ],
  },
  {
    name: "a guardian waits for news",
    parts: [
      (() => {
        const part = goalOf(watcher(), {
          ready: ({ stage }) => stage!.looks >= 2,
        });
        const play = part.play!;
        part.play = {
          ...play,
          setup: (s, m) => {
            play.setup?.(s, m);
            // Nothing happens, so it waits a whole second.
            s.lively = false;
          },
        };
        return part;
      })(),
    ],
    wait: 300,
  },
  {
    name: "a hunter waits for its head start",
    parts: [
      goalOf(from(hunting, "waits for the head start"), {
        ready: ({ stage }) => stage!.looks >= 2,
      }),
    ],
  },
  {
    name: "a goal is paused",
    parts: [
      {
        ...acting(follower()),
        before: async (side, id) => {
          const { goal_id } = await goalStatus(side, id);
          await call(side, ADMIN, "agent_goal", { action: "pause", goal_id });
        },
      },
    ],
  },
  {
    name: "a goal is being cancelled",
    parts: [
      {
        ...acting(follower()),
        before: async (side, id) => {
          await Bun.sleep(100);
          const { goal_id } = await goalStatus(side, id);
          void call(side, ADMIN, "agent_goal", {
            action: "cancel",
            goal_id,
          }).catch(() => {});
        },
      },
    ],
    lasts: 700,
  },
  {
    name: "the pack keeps the end of an action to itself",
    parts: [
      {
        ...acting(fighter(), kindOf("engage")),
        reply: (task) =>
          task.op === "command" && task.input.behavior?.kind === "engage"
            ? { silent: true }
            : undefined,
      },
    ],
    lasts: 8000,
  },
  {
    name: "the pack stops answering",
    parts: [acting(fighter(), kindOf("engage"))],
    pack: (side) => side.pack.rest(),
    isGone: true,
    lasts: 8000,
  },
  {
    name: "the pack takes tasks and answers none",
    parts: [acting(fighter(), kindOf("engage")), acting(follower())],
    pack: async (side) => void (worldOf(side).isMute = true),
    lasts: 8000,
  },
  {
    name: "the connection is lost during an action",
    parts: [acting(fighter(), kindOf("engage"))],
    pack: (side) => side.pack.drop(),
  },
  {
    name: "a character acts for its embodied run",
    parts: [
      {
        embodied: explore,
        service: listen,
        ready: ({ acting: n }) => n >= 1,
        says: '"action":"wait"',
      },
    ],
    lasts: 600,
  },
  { name: "a goal is about to begin", parts: [beginning(stuck("x").goal)] },
  {
    name: "a guardian is about to begin",
    parts: [beginning(fighter().goal)],
  },
  {
    name: "an embodied run is about to begin",
    parts: [beginning(undefined, explore)],
  },
  {
    name: "goals and embodied runs at once",
    parts: [
      acting(follower()),
      acting(from(simple, "harvests and replants")),
      acting(hunter(), kindOf("pursue")),
      goalOf(stuck("looks"), { ready: ({ stage }) => stage!.looks === 1 }),
      {
        embodied: explore,
        service: listen,
        ready: ({ acting: n }) => n >= 1,
      },
      {
        embodied: explore,
        service: silent,
        ready: ({ asked }) => asked === 1,
      },
    ],
    lasts: 600,
  },
];

// ── The world ──────────────────────────────────────────────────────────────

class StopWorld extends GoalWorld {
  /** By the name of the character. */
  readonly parts = new Map<string, Part>();
  readonly acting = new Map<string, number>();
  readonly looking = new Map<string, number>();
  readonly claims = new Map<string, number>();
  /** Whether no task gets an answer any more. */
  isMute = false;

  constructor(generation: string) {
    super(generation);
    // Actions take the time that a case gives them, whoever waits for them.
    this.pace = "clock";
  }
  private count(all: Map<string, number>, name: string): number {
    all.set(name, (all.get(name) ?? 0) + 1);
    return all.get(name)!;
  }
  override perform(task: Task): TaskResult & Reply {
    const result = this.answer(task);
    return this.isMute ? { ...result, silent: true } : result;
  }
  private answer(task: Task): TaskResult & Reply {
    const name =
      task.type === "agentOp" && task.op !== "lease"
        ? this.agents.get(task.identity)?.name
        : undefined;
    const part = this.parts.get(name ?? "");
    if (!part || !name || task.type !== "agentOp") return super.perform(task);
    const polls = task.op === "command" && task.input.action === "status";
    const n =
      task.op === "observe"
        ? this.count(this.looking, name)
        : task.op === "delegate"
          ? this.count(this.claims, name)
          : task.op === "command" && !polls
            ? this.count(this.acting, name)
            : 0;
    const own = polls ? undefined : part.reply?.(task, n);
    return { ...super.perform(task), ...own };
  }
}
const worldOf = (side: Side) => side.pack.world as unknown as StopWorld;

async function goalStatus(side: Side, agent: string) {
  const { data } = await call(side, ADMIN, "agent_goal", { action: "list" });
  return (
    data as { goals: Array<{ agent_id: string; goal_id: string }> }
  ).goals.find((g) => g.agent_id === agent)!;
}

// ── Comparable records ─────────────────────────────────────────────────────

const UUID =
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;
/** Moments near this one. Others belong to a play. */
const MOMENT = /\b\d{13}(?:\.\d+)?\b/g;

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, v]) => [k, sorted(v)])
        )
      : value;

function plain(value: unknown, ids: Map<string, string>): string {
  return JSON.stringify(sorted(value))
    .replace(MOMENT, (t) =>
      Math.abs(Number(t) - Date.now()) < 300_000 ? '"NOW"' : t
    )
    .replace(UUID, (id) => {
      if (!ids.has(id)) ids.set(id, `ID${ids.size}`);
      return ids.get(id)!;
    });
}

interface Told {
  /** The tasks about each character, and which of them came after the stop. */
  tasks: string[][];
  late: number;
  /** Whether the pack may give the character to somebody else. */
  free: boolean[];
  orders: string[];
  files: string[];
  /** Milliseconds from the stop to the last task, and until the bridge was gone. */
  last: number;
  took: number;
}

const isCounted = (task: Task): task is AgentTask =>
  task.type === "agentOp" &&
  task.op !== "lease" &&
  !(task.input.action === "status" && task.input.action_id !== undefined);

async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 5000; i++) {
    if (done()) return;
    await Bun.sleep(2);
  }
  throw new Error(`waited in vain for ${what}`);
}

/** Lets a service answer for each part. The names of the characters tell them apart. */
function serve(jev: FakeJev, parts: Part[], names: string[]): number[] {
  const asked = parts.map(() => 0);
  jev.answer = async ({ body }) => {
    const { state, questions } = JSON.parse(body) as {
      state: JsonObject;
      questions: Record<string, Question>;
    };
    const seen = state["observed"] as { view: { name: string } } | undefined;
    const i = seen
      ? names.indexOf(seen.view.name)
      : // Only one goal of a case asks.
        parts.findIndex((p) => p.goal && p.service);
    const service = parts[i]?.service;
    if (!service) return reply({ status: 500 }, questions);
    return reply(service({ n: ++asked[i]!, state, questions }), questions);
  };
  return asked;
}

async function play(lane: Lane, side: Side, c: Case): Promise<Told> {
  const world = worldOf(side);
  const names = c.parts.map((_, i) => `Stop${i}`);
  const asked = serve(lane.jevs[sideOf(lane, side)], c.parts, names);
  const ids: string[] = [];
  for (const name of names) {
    const made = await call(side, ADMIN, "agent", { action: "create", name });
    ids.push((made["data"] as JsonObject)["agent_id"] as string);
  }
  await call(side, ADMIN, "agent", { action: "release" });
  await side.pack.settle();
  side.pack.seen.length = 0;
  for (const [i, part] of c.parts.entries()) {
    world.parts.set(names[i]!, part);
    if (part.goal) world.begins(names[i]!, part.play!);
    const starting = part.goal
      ? call(side, ADMIN, "agent_goal", {
          action: "start",
          agent: names[i]!,
          request_id: names[i]!,
          ...part.goal,
        })
      : call(side, ADMIN, "embodied_agent", {
          action: "start",
          agent_id: ids[i]!,
          ...part.embodied,
        });
    if (part.isPending) {
      void starting.catch(() => {});
      continue;
    }
    const started = await starting;
    assert.equal(started["success"], true, JSON.stringify(started));
  }
  await Promise.all(
    c.parts.map(async (part, i) => {
      const name = names[i]!;
      await until(`${side.name}: ${name} of ${c.name}`, () =>
        part.ready({
          stage: world.stages.get(ids[i]!),
          acting: world.acting.get(name) ?? 0,
          asked: asked[i]!,
          claims: world.claims.get(name) ?? 0,
          looks: world.looking.get(name) ?? 0,
        })
      );
      await part.before?.(side, ids[i]!);
    })
  );
  await Bun.sleep(c.wait ?? 150);
  await c.pack?.(side);
  const before = side.pack.seen.length;
  const [begun, wall] = [performance.now(), Date.now()];
  await side.stop();
  const took = performance.now() - begun;
  const seen = side.pack.seen.slice();
  const dir = lane.dirs[sideOf(lane, side)];
  const files = (() => {
    try {
      return readdirSync(dir).sort();
    } catch {
      return [];
    }
  })();
  const printed = seen.map(({ task }) => JSON.stringify(task)).join();
  assert.doesNotMatch(printed, SECRETS, `${side.name} tells the pack a secret`);
  return {
    tasks: ids.map((id, i) => {
      const random = new Map<string, string>();
      return seen
        .filter(
          ({ task }) =>
            isCounted(task) && [id, names[i]!].includes(task.identity)
        )
        .map(({ task }) => {
          const { id: _id, ...rest } = task;
          return plain(rest, random);
        });
    }),
    last: Math.max(0, (seen.slice(before).at(-1)?.at ?? 0) - wall),
    late: seen.slice(before).filter(({ task }) => isCounted(task)).length,
    free: ids.map((id) => world.agents.get(id)!.owner === ""),
    orders: ids.map((id) => world.stages.get(id)?.op ?? "none"),
    files: files.map((name) =>
      plain(JSON.parse(readFileSync(join(dir, name), "utf8")), new Map())
    ),
    took,
  };
}

// ── Comparing ──────────────────────────────────────────────────────────────

let failures = 0;
let tasks = 0;
const SHARE = 0.15;

function compareTold(c: Case, ts: Told, blood: Told): void {
  for (const [i, wanted] of ts.tasks.entries()) {
    const got = blood.tasks[i]!;
    const at = wanted.findIndex((text, n) => text !== got[n]);
    if (at >= 0 || wanted.length !== got.length) {
      const n = at < 0 ? wanted.length : at;
      throw new Error(
        `task ${n} of ${wanted.length} and ${got.length} about character ${i}${difference(wanted[n], got[n])}`
      );
    }
    const { says } = c.parts[i]!;
    if (says) assert(wanted.join().includes(says), `never says ${says}`);
  }
  assert.equal(blood.late, ts.late, "tasks after the stop");
  assert.deepEqual(blood.free, ts.free);
  assert.deepEqual(blood.orders, ts.orders);
  assert.deepEqual(blood.files, ts.files);
  assert(
    ts.took >= (c.lasts ?? 0),
    `TypeScript only takes ${ts.took} ms, so this is about something else`
  );
  if (c.isGone) {
    // Nothing more can be told apart from the time.
    assert(blood.took > 14_000 && blood.took < 16_500, `${blood.took} ms`);
    assert(ts.took > 14_000 && ts.took < 21_500, `${ts.took} ms`);
    if (ts.took - blood.took > 500) note("lastPoll");
    return;
  }
  const leeway = SHARE * ts.took;
  assert(
    Math.abs(blood.last - ts.last) < 200 + leeway,
    `the last task of Blood comes after ${blood.last} ms, of TypeScript after ${ts.last} ms`
  );
  // Blood is a process of its own, whose listeners look every 200 ms whether they shall end.
  assert(
    blood.took > ts.took - 200 - leeway && blood.took < ts.took + 700 + leeway,
    `Blood takes ${Math.round(blood.took)} ms to stop, TypeScript ${Math.round(ts.took)} ms`
  );
}

async function compare(executable: string, name: string): Promise<void> {
  const make = () => cases().find((one) => one.name === name)!;
  const c = make();
  try {
    const lane = await openLane(executable, {
      temp,
      world: (generation) => new StopWorld(generation),
    });
    // A bridge that stops while it still reads the certificates waits for them.
    await Bun.sleep(1000);
    // Both sides need plays of their own, because plays count.
    const [ts, blood] = await both(lane.pair, (side) =>
      play(lane, side, make())
    );
    for (const side of [lane.pair.ts, lane.pair.blood]) await side.pack.stop();
    for (const jev of lane.jevs) jev.stop();
    assert.doesNotMatch(lane.pair.log.join(""), SECRETS);
    const count = ts!.tasks.flat().length;
    tasks += count;
    if (verbose)
      console.log(
        `${c.name}: ${count} tasks, ${ts!.late} after the stop, last after ${ts!.last} and ${blood!.last} ms, gone after ${Math.round(ts!.took)} and ${Math.round(blood!.took)} ms`
      );
    compareTold(c, ts!, blood!);
  } catch (error) {
    failures++;
    process.stderr.write(
      `\nMISMATCH ${c.name}\n${String((error as Error).stack).slice(0, 1500)}\n`
    );
  }
}

const LANES = 4;
async function main(executable: string): Promise<boolean> {
  // The TypeScript bridge logs every connection.
  const { error } = console;
  console.error = () => {};
  const left = cases()
    .map(({ name }) => name)
    .filter((name) => !only || name.includes(only));
  const count = left.length;
  const work = async () => {
    for (let next = left.shift(); next; next = left.shift())
      await compare(executable, next);
  };
  await Promise.all(Array.from({ length: LANES }, work));
  console.error = error;
  for (const [name, reason] of Object.entries(KNOWN)) {
    if (seenKnown.has(name)) console.log(`- ${name}: ${reason}`);
    else if (!only) {
      failures++;
      console.log(`Known difference ${name} no longer occurs`);
    }
  }
  console.log(`${count} stops with ${tasks} tasks, ${failures} mismatches`);
  return failures === 0;
}

const built = process.argv.find((a) => a.startsWith("--bridge="))?.slice(9);
const fine = await (
  built
    ? main(bridgeWithFakeService(built))
    : withExecutable("bridge.parity.goals.main", ["goals"], main, true)
).finally(() => rmSync(temp, { recursive: true, force: true }));
process.exit(fine ? 0 : 1);
