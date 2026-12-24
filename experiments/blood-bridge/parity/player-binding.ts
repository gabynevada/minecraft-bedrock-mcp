/**
 * Compares players that the bridge itself plays (`bindPlayer` of src/controller/embodied/binding.ts
 * and player_binding.blood), without Minecraft: claims, looks, actions, cancelled looks, closing at
 * bad moments and lost worlds. Needs `blood` in the PATH.
 *
 *     bun parity/player-binding.ts
 *
 * Every play runs on both sides against a simulated pack of its own. The Blood side is a program that
 * plays a script (player-binding.blood). Its results go through the transport of the TypeScript
 * controller, so that both sides are judged by what the controller would learn. The tasks for the
 * pack must be equal, too.
 */
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { agentContext, type AgentContext } from "../../../src/agent/context.js";
import type { AgentService } from "../../../src/agent/service.js";
import { bindPlayer } from "../../../src/controller/embodied/binding.js";
import {
  type Command,
  PlayerToolTransport,
} from "../../../src/controller/embodied/transport.js";
import { MinecraftPackMCPServer } from "../../../src/server-pack.js";
import type { PackBridge } from "../../../src/transport/pack-bridge.js";
import { ready, UUID } from "./agent-bridges.js";
import { AgentPack } from "./agent-world.js";
import { difference } from "./delivery.js";
import { withExecutable } from "./harness.js";
import { PlayerWorld, randomScene } from "./player-world.js";
import { onFreePorts, servers } from "./ports.js";
import { type JsonObject, random, type Script } from "./two-bridges.js";

const ME = "agent_fake1_a";

type Step =
  | { op: "claim"; role?: string }
  | { op: "sleep"; ms: number }
  | { op: "cancel" | "close" }
  | { op: "observe" | "glance"; look?: true }
  | { op: "act"; command: Command; include?: true };

interface Play {
  name: string;
  agent?: string;
  main: Step[];
  side?: Step[];
  before?: (world: PlayerWorld) => void;
  /** What the pack does, by the number of the task. */
  script?: Script;
  /** What happens so many milliseconds after the player was bound. */
  events?: Array<[number, (pack: AgentPack) => unknown]>;
  /** What the main list must learn on TypeScript, one text for each step. */
  says: string[];
}

/** The accepted difference. The script fails when it no longer occurs. */
const RELEASE_AFTER_DROP =
  "After a dropped connection to the same world, closing a bound player tells the pack to release it. TypeScript sends nothing, because the binding still names the old connection, so the pack keeps the player from everybody until its lease ends after 15 seconds.";
let releasesAfterDrop = 0;

const claim: Step = { op: "claim" };
const close: Step = { op: "close" };
const observe: Step = { op: "observe" };
const act = (command: Command, include?: true): Step => ({
  op: "act",
  command,
  ...(include ? { include } : {}),
});
const look = act({ tool: "look", args: { yaw: 5, pitch: 0 } });
const wait = (duration_ms: number): Step =>
  act({ tool: "wait", args: { after: 0, duration_ms } });
const sleep = (ms: number): Step => ({ op: "sleep", ms });
const onTask =
  (n: number, reply: ReturnType<Script>): Script =>
  (_task, nth) =>
    nth === n ? reply : undefined;
const drop = async (pack: AgentPack) => {
  pack.world.restart("next-world");
  pack.generation = "next-world";
  await pack.drop();
};

const PLAYS: Play[] = [
  {
    name: "the usual way",
    main: [
      observe,
      look,
      claim,
      claim,
      observe,
      { op: "glance" },
      look,
      act({ tool: "look", args: { yaw: 5, pitch: 0 } }, true),
      act(
        { tool: "move", args: { forward: 1, gait: "walk", duration_ms: 100 } },
        true
      ),
      act({ tool: "wait", args: { after: 0, duration_ms: 80 } }, true),
      act({ tool: "craft", args: { recipe: "stick" } }),
      act({ tool: "equip", args: { slot: 3 } }),
      act({ tool: "chat", args: { message: "hi" } }),
      act({ tool: "chat", args: { message: "/kill" } }),
      act({ tool: "place", args: { jump: true } }),
      act({ tool: "interact", args: { if_entity: "cow" } }),
      act({ tool: "mine" }),
      act({ tool: "attack", args: { if_mob: "zombie" } }),
      act({ tool: "equip", args: { slot: 99 } }),
      close,
      observe,
      look,
      claim,
      close,
    ],
    says: [
      "view",
      "PLAYER_OPERATION_FAILED",
      '"success":true',
      '"success":true',
      "view",
      "png",
      "completed",
      "observation",
      "observation",
      "observation",
      "completed",
      "completed",
      "completed",
      "PLAYER_OPERATION_FAILED",
      "completed",
      "completed",
      "completed",
      "NO_TARGET",
      "PLAYER_OPERATION_FAILED",
      "null",
      "PLAYER_OPERATION_FAILED",
      "PLAYER_OPERATION_FAILED",
      "SESSION_CLOSED",
      "null",
    ],
  },
  {
    name: "only an administrator can take a player",
    main: [{ op: "claim", role: "agent" }, look, claim, look, close],
    says: [
      "ADMIN_REQUIRED",
      "PLAYER_OPERATION_FAILED",
      '"success":true',
      "completed",
      "null",
    ],
  },
  {
    name: "a player that does not exist",
    agent: "agent_fake9_a",
    main: [observe, claim, claim, look, close],
    says: [
      "PLAYER_OPERATION_FAILED",
      "AGENT_NOT_FOUND",
      "AGENT_NOT_FOUND",
      "PLAYER_OPERATION_FAILED",
      "null",
    ],
  },
  {
    name: "somebody else has the player",
    main: [claim, observe, look, close],
    script: (task) => {
      if (task.type === "agentOp" && task.op === "delegate")
        return {
          statusCode: -1,
          statusMessage: "CONTROL_IN_USE: held by agent_fake2_a",
        };
      return undefined;
    },
    says: ["", "view", "PLAYER_OPERATION_FAILED", "null"],
  },
  {
    name: "the answer to the claim gets lost",
    main: [claim, look, close],
    script: onTask(0, { drop: true }),
    says: ["HANDOFF_RESULT_UNKNOWN", "PLAYER_OPERATION_FAILED", "null"],
  },
  {
    name: "a cancelled look",
    main: [
      claim,
      { op: "observe", look: true },
      { op: "observe", look: true },
      observe,
      look,
      close,
    ],
    side: [sleep(400), { op: "cancel" }],
    script: onTask(1, { pause: 900 }),
    says: ["true", "", "", "view", "completed", "null"],
  },
  {
    name: "a cancelled look does not end an action",
    main: [claim, wait(700), close],
    side: [sleep(300), { op: "cancel" }],
    says: ["true", "completed", "null"],
  },
  {
    name: "closing during an action",
    main: [claim, wait(4000), look],
    side: [sleep(400), close],
    says: ["true", "", "PLAYER_OPERATION_FAILED"],
  },
  {
    name: "closing during a look",
    main: [claim, observe, look],
    side: [sleep(400), close],
    script: onTask(1, { pause: 900 }),
    says: ["true", "", "PLAYER_OPERATION_FAILED"],
  },
  {
    name: "closing during the claim",
    main: [claim, look],
    side: [sleep(200), close],
    script: onTask(0, { before: () => Bun.sleep(600) }),
    says: ["SESSION_CLOSED", "PLAYER_OPERATION_FAILED"],
  },
  {
    name: "the world starts again during an action",
    main: [claim, wait(4000), observe, claim, close],
    events: [[500, drop]],
    says: ["true", "", "PLAYER_OPERATION_FAILED", "SESSION_CLOSED", "null"],
  },
  {
    name: "lost answers",
    main: [claim, look, sleep(400), look, close],
    script: onTask(1, { drop: true }),
    says: ["true", "RESULT_UNKNOWN", "null", "PLAYER_OPERATION_FAILED", "null"],
  },
  {
    name: "a dead player",
    main: [claim, look, act({ tool: "jump" }), observe, close],
    before: (world) => void (world.agents.get(ME)!.lifecycle = "dead"),
    says: ["", "", "", "", "null"],
  },
];

// ── Playing ────────────────────────────────────────────────────────────────

interface Told {
  main: string[];
  side: string[];
  tasks: JsonObject[];
}

/** What a step teaches the controller, as text. */
async function learn(work: () => Promise<unknown>): Promise<string> {
  try {
    return JSON.stringify((await work()) ?? null);
  } catch (error) {
    const { message } = error as Error;
    // A program error of TypeScript is no answer either.
    return `throws ${/^[A-Z_]+$/.test(message) ? message : "RESULT_UNKNOWN"}`;
  }
}

async function useTransport(
  client: PlayerToolTransport,
  s: Step,
  signal: AbortSignal
) {
  if (s.op === "observe") return client.observe(signal);
  if (s.op === "glance") return client.glance(signal);
  assert(s.op === "act");
  let seen: unknown;
  const state = await client.act(
    s.command,
    s.include ? (frame) => void (seen = frame) : undefined
  );
  return { state, ...(seen ? { observation: seen } : {}) };
}

function newPack(port: number, play: Play): AgentPack {
  const world = new PlayerWorld("parity-world");
  world.promptJobs = true;
  world.scene = randomScene(random(3));
  world.add(ME, "Pip");
  play.before?.(world);
  world.begin(play.script);
  return new AgentPack(`http://127.0.0.1:${port}`, world, {});
}

/** The tasks without what is random, each random ID by its first appearance. */
function tasksOf(pack: AgentPack): JsonObject[] {
  const ids = new Map<string, string>();
  return pack.seen
    .filter(({ task }) => !(task.type === "agentOp" && task.op === "lease"))
    .map(({ task }) => {
      const { id: _id, expires: _e, ...plain } = task as unknown as JsonObject;
      const text = JSON.stringify({
        ...plain,
        text: JSON.stringify(plain["input"] ?? null),
      });
      return JSON.parse(
        text.replace(UUID, (id) => {
          if (!ids.has(id)) ids.set(id, `ID${ids.size}`);
          return ids.get(id)!;
        })
      ) as JsonObject;
    });
}

const happen = (play: Play, pack: AgentPack) =>
  Promise.all(
    (play.events ?? []).map(async ([ms, what]) => {
      await Bun.sleep(ms);
      await what(pack);
    })
  );

async function onTypeScript(play: Play): Promise<Told> {
  const { server, ports } = await onFreePorts(2, async (ports) => {
    const server = new MinecraftPackMCPServer();
    await server.start(ports[0]!, ports[1]!, "parity-admin");
    return { server, ports };
  });
  const { agents, bridge } = server as unknown as {
    agents: AgentService;
    bridge: PackBridge;
  };
  const pack = newPack(ports[0]!, play);
  await pack.settle();
  const worldSignal = bridge.connectionSignal;
  const admin = {
    initialized: true,
    closed: false,
    controllerKey: "administrator",
    agentId: "default",
    access: { role: "admin", principal: "admin" },
    ...(worldSignal ? { worldSignal } : {}),
  } as AgentContext;
  agents.opened(admin);
  const bound = agentContext.run(admin, () =>
    bindPlayer(agents, play.agent ?? ME)
  );
  const looks = new AbortController();
  const run = async (steps: Step[]) => {
    const out: string[] = [];
    for (const s of steps)
      out.push(
        await learn(async () => {
          switch (s.op) {
            case "sleep":
              return Bun.sleep(s.ms);
            case "cancel":
              return looks.abort();
            case "close":
              return bound.close();
            case "claim":
              return agentContext.run(
                s.role
                  ? ({
                      ...admin,
                      access: { ...admin.access, role: s.role },
                    } as AgentContext)
                  : admin,
                () => bound.claim()
              );
            default:
              return useTransport(
                bound.client as PlayerToolTransport,
                s,
                "look" in s ? looks.signal : new AbortController().signal
              );
          }
        })
      );
    return out;
  };
  const [main, side] = await Promise.all([
    run(play.main),
    run(play.side ?? []),
    happen(play, pack),
  ]);
  await pack.settle();
  const tasks = tasksOf(pack);
  await server.stopForTest();
  await pack.stop();
  return { main, side, tasks };
}

/** The call that the transport makes for a step. */
async function invoked(s: Step): Promise<JsonObject> {
  let call: JsonObject = {};
  const spy = new PlayerToolTransport(async (tool, args) => {
    call = { op: "call", tool, args: args as JsonObject };
    throw new Error("spied");
  });
  await useTransport(spy, s, new AbortController().signal).catch(() => {});
  return { ...call, ...("look" in s ? { look: true } : {}) };
}

type Raw = null | string | { result: JsonObject; images?: string[] };

async function onBlood(executable: string, play: Play): Promise<Told> {
  const script = async (steps: Step[]) =>
    Promise.all(
      steps.map(async (s) =>
        s.op === "observe" || s.op === "glance" || s.op === "act"
          ? await invoked(s)
          : (s as unknown as JsonObject)
      )
    );
  const [main, side] = [await script(play.main), await script(play.side ?? [])];
  return onFreePorts(1, async ([port]) => {
    const child = Bun.spawn([executable], {
      stdin: Buffer.from(
        JSON.stringify({ port, agent: play.agent ?? ME, main, side })
      ),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PACK_BIND_HOST: "127.0.0.1" },
    });
    servers.add(child);
    const errors = new Response(child.stderr).text();
    await Promise.race([ready(port!), child.exited]);
    const pack = newPack(port!, play);
    await pack.settle();
    const happened = happen(play, pack);
    // The program ends its server only when both lists are through.
    const lines = (await new Response(child.stdout).text()).trim().split("\n");
    const tasks = tasksOf(pack);
    assert.equal(await child.exited, 0, await errors);
    servers.delete(child);
    await happened;
    await pack.stop().catch(() => {});
    const told = lines.map((line) => JSON.parse(line) as Array<[Raw, number]>);
    const judge = (steps: Step[], results: Array<[Raw, number]>) =>
      Promise.all(
        steps.map((s, i) =>
          learn(async () => {
            const [raw] = results[i]!;
            if (raw === null || (typeof raw === "object" && s.op === "claim")) {
              if (!raw) return null;
              // Only the server names the code of an ordinary failure on TypeScript.
              const { code: _code, ...plain } = raw.result;
              return plain;
            }
            return useTransport(
              new PlayerToolTransport(async () => {
                if (typeof raw === "string") throw new Error(raw);
                const images = raw.images!.map((data) => ({
                  mimeType: "image/png",
                  data,
                }));
                return { ...raw.result, images } as never;
              }),
              s,
              new AbortController().signal
            );
          })
        )
      );
    return {
      main: await judge(play.main, told[0]!),
      side: await judge(play.side ?? [], told[1]!),
      tasks,
    };
  });
}

/** Members in one order, and pictures only as such: player-mode.ts compares their pixels. */
const sorted = (_key: string, v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
    : v;
const plain = (text: string) => {
  if (text.startsWith("throws")) return text;
  return JSON.stringify(JSON.parse(text), sorted).replace(
    /"png":"[^"]+"/,
    '"png":"picture"'
  );
};

process.env["MCP_AGENT_MODE"] = "manual";
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
let failures = 0;
let steps = 0;
let tasksCompared = 0;
const { log, error } = console;
const fail = (text: string) => {
  failures++;
  log(`MISMATCH ${text}`);
};
await withExecutable(
  "bridge.parity.player_binding.main",
  ["player-binding"],
  async (executable) => {
    // The bridge in this process prints about its packs.
    console.log = console.error = () => {};
    for (const play of PLAYS) {
      if (only && !play.name.includes(only)) continue;
      try {
        const [ts, blood] = await Promise.all([
          onTypeScript(play),
          onBlood(executable, play),
        ]);
        for (const list of ["main", "side"] as const)
          for (const [i, text] of ts[list].entries()) {
            steps++;
            const [a, b] = [text, blood[list][i]!].map(plain);
            if (a !== b)
              fail(
                `${play.name}: ${list} ${i} ${JSON.stringify((play[list] ?? [])[i])}${difference(a, b)}`
              );
            if (list === "main" && !text.includes(play.says[i]!))
              fail(
                `${play.name}: TypeScript learned ${text.slice(0, 200)} at ${i}, not ${play.says[i]}`
              );
          }
        tasksCompared += ts.tasks.length;
        const last = blood.tasks.at(-1);
        if (play.name === "lost answers" && last?.["op"] === "release") {
          assert.notEqual(ts.tasks.at(-1)?.["op"], "release");
          blood.tasks.pop();
          releasesAfterDrop++;
        }
        if (!isDeepStrictEqual(ts.tasks, blood.tasks)) {
          const [a, b] = [ts, blood].map(({ tasks }) =>
            JSON.stringify(tasks, sorted)
          );
          fail(`${play.name}: tasks${difference(a, b)}`);
        }
      } catch (problem) {
        fail(`${play.name}: ${(problem as Error).stack}`);
      }
    }
    console.log = log;
    console.error = error;
  },
  true
);
if (releasesAfterDrop) console.log(`known difference: ${RELEASE_AFTER_DROP}`);
else if (!only) fail("the known difference no longer occurs");
console.log(
  `${steps} steps and ${tasksCompared} tasks compared, ${failures} mismatches`
);
process.exit(failures ? 1 : 0);
