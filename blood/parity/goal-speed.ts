/**
 * Times a fight of a `protect` goal in both bridges, with a simulated pack and a fake decision
 * service on this machine: how long the player takes from one look to the next, with the questions
 * and orders in between, and how many connections the questions need.
 *
 *     bun parity/goals-real.ts build /tmp/goals-bridge
 *     bun parity/goal-speed.ts /tmp/goals-bridge [MORE...] [--looks=100] [--rounds=3] [--late=0]
 *
 * `--late` is how many milliseconds the service thinks. The TypeScript bridge runs in this process,
 * because an executable one would ask the real service. No game takes part.
 */
import assert from "node:assert/strict";
import { basename } from "node:path";
import { ADMIN, ask, type Side, startPair, TEAM } from "./agent-bridges.js";
import { guarding } from "./goal-scenes.js";
import { GoalWorld, type Play } from "./goal-world.js";
import { bridgeWithFakeService, option } from "./harness.js";
import { FakeJev, type Question, reply } from "./jev-service.js";
import type { JsonObject } from "./two-bridges.js";

const LOOKS = option("looks", 100);
const ROUNDS = option("rounds", 3);
const LATE = option("late", 0);
const paths = process.argv
  .slice(2)
  .filter((a) => !a.startsWith("--"))
  .map(bridgeWithFakeService);
assert(paths.length, "Name a bridge that asks the fake service");

let tsPort = 0;
const plainFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    return url.startsWith("https://api.typesafe.ai/")
      ? plainFetch(`http://127.0.0.1:${tsPort}/v1/systemone`, init)
      : plainFetch(input as string, init);
  },
  plainFetch
);

const scene = guarding.find((s) => s.name === "strikes back for the ward")!;
/** The scene, but the wolf keeps biting, and the end comes later. */
function longFight(): Play {
  const usual = scene.play();
  return {
    ...usual,
    look: (s, n, task, m) =>
      usual.look?.(s, n >= LOOKS ? 8 : n % 3 === 2 ? 2 : 3, task, m),
  };
}

async function call(side: Side, name: string, args: JsonObject, who = TEAM) {
  const { body } = await ask(
    side,
    who,
    "tools/call",
    `"name":"${name}","arguments":${JSON.stringify(args)},`
  );
  const { structuredContent } = body["result"] as unknown as {
    structuredContent: JsonObject;
  };
  assert(structuredContent, JSON.stringify(body));
  return structuredContent;
}

let fights = 0;
async function fight(side: Side, jev: FakeJev) {
  const service = scene.service!() as (asked: object) => never;
  jev.answer = async ({ body }) => {
    const { state, questions } = JSON.parse(body) as {
      state: JsonObject;
      questions: Record<string, Question>;
    };
    if (LATE) await Bun.sleep(LATE);
    return reply(service({ n: 1, state, questions }), questions);
  };
  const name = `F${++fights}`;
  await call(side, "agent", { action: "create", name });
  const world = side.pack.world as GoalWorld;
  const stage = world.begins(name, longFight());
  await call(side, "agent", { action: "release" });
  await side.pack.settle();
  const asked = jev.heard.length;
  const connections = jev.connections;
  const began = performance.now();
  const started = await call(side, "agent_goal", {
    action: "start",
    agent: name,
    request_id: name,
    goal: scene.goal as JsonObject,
    limits: { max_actions: 1000, max_model_calls: 1000 },
  });
  const { goal_id } = started["data"] as JsonObject;
  let state = "running";
  while (["running", "pausing", "cancelling"].includes(state)) {
    const got = await call(side, "agent_goal", {
      action: "wait",
      goal_id: goal_id!,
      wait_ms: 10_000,
    });
    assert(performance.now() - began < 60_000, "the fight does not end");
    // A long record is kept as a resource.
    const { state: now } = (got["data"] ?? {}) as { state?: string };
    state = now ?? (stage.looks < LOOKS ? "running" : "over");
  }
  const ms = performance.now() - began;
  await call(side, "agent", { action: "remove", agent: name }, ADMIN);
  return {
    look: ms / stage.looks,
    looks: stage.looks,
    acts: stage.acts,
    questions: jev.heard.length - asked,
    connections: jev.connections - connections,
  };
}

const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[values.length >> 1]!;
const show = (name: string, all: Awaited<ReturnType<typeof fight>>[]) => {
  const last = all.at(-1)!;
  console.log(
    `${name.padEnd(14)} ${median(all.map((f) => f.look)).toFixed(2)} ms a look; ${last.looks} looks, ${last.acts} actions, ${last.questions} questions, ${last.connections} connections`
  );
};
const log = console.error;
console.error = () => {};
for (const [i, path] of paths.entries()) {
  const [forTs, forBlood] = [await FakeJev.start(), await FakeJev.start()];
  tsPort = forTs.port;
  const pair = await startPair(path, {
    env: { TYPESAFE_API_KEY: "parity-key", TYPESAFE_MODEL: "" },
    bloodEnv: {
      PARITY_JEV_URL: `http://127.0.0.1:${forBlood.port}/v1/systemone`,
    },
    world: (generation) => new GoalWorld(generation),
  });
  const ts = [];
  const blood = [];
  for (let round = 0; round < ROUNDS; round++) {
    if (!i) ts.push(await fight(pair.ts, forTs));
    blood.push(await fight(pair.blood, forBlood));
  }
  if (!i) show("TypeScript", ts);
  show(basename(path), blood);
  await pair.stop();
  for (const jev of [forTs, forBlood]) jev.stop();
}
console.error = log;
process.exit(0);
