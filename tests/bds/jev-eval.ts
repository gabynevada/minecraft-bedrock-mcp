/** Opt-in paid Jev evaluation. Run only against the disposable local BDS stack.
 * TYPESAFE_API_KEY is read from the environment and never written to reports.
 * Administrative setup/readback is separate from restricted actor actions.
 */
import { configuredJevModel } from "../../src/controller/jev.js";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";

const key = process.env["TYPESAFE_API_KEY"];
assert(key, "Set TYPESAFE_API_KEY before running this opt-in evaluation");
const output = process.env["JEV_EVAL_OUTPUT"] ?? "/tmp/mcp-jev-eval";
mkdirSync(output, { recursive: true });
const model = configuredJevModel();
const modes = (process.env["JEV_EVAL_MODES"] ?? "rules,jev").split(",");
assert(modes.every((m) => ["rules", "jev", "jev-hybrid"].includes(m)));
const requests: Record<string, unknown>[] = [];
const episodes: Record<string, unknown>[] = [];
const transport: { tool: string; ms: number }[] = [];
let inputTokens = 0;
let calls = 0;
function save() {
  writeFileSync(
    `${output}/results.json`,
    JSON.stringify(
      {
        model,
        date: new Date().toISOString(),
        inputTokens,
        estimatedModelCostUsd: (inputTokens * 0.042) / 1_000_000,
        requests,
        episodes,
        transport,
        limitations: [
          "Small controlled fixture, not a general Minecraft benchmark.",
          "No main-model API baseline; deterministic rules are the comparison.",
          "Replay uses ideal structured state, including crop maturity absent from observe.",
          "Live farming task identifies a known mature crop in its goal; maturity is not inferred from an image.",
          "Live retreat measures distance, not sustained combat or survival.",
          "Observation latency includes the current renderer even with image:false.",
        ],
      },
      null,
      2
    )
  );
}
async function choose(
  label: string,
  state: unknown,
  criteria: Record<string, string>,
  instructions: string,
  expected?: string
) {
  assert(++calls <= 120, "Evaluation request budget exhausted");
  const started = performance.now();
  const response = await fetch("https://api.typesafe.ai/v1/systemone", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      state,
      questions: { action: { type: "choice", instructions, criteria } },
    }),
    signal: AbortSignal.timeout(10000),
  });
  // Never include request headers, credentials or arbitrary API error bodies.
  assert(response.ok, `TypeSafe HTTP ${response.status}`);
  const body = (await response.json()) as {
    model: string;
    answers: {
      action: {
        type: string;
        choice: string;
        confidence: number;
        probabilities: Record<string, number>;
      };
    };
    usage: { input_tokens: number };
  };
  const ms = performance.now() - started;
  const answer = body.answers.action;
  assert.equal(answer.type, "choice");
  assert(
    Object.prototype.hasOwnProperty.call(criteria, answer.choice),
    "Invalid action choice"
  );
  assert(Number.isFinite(answer.confidence));
  assert(answer.confidence >= 0 && answer.confidence <= 1);
  assert(Number.isFinite(body.usage.input_tokens));
  inputTokens += body.usage.input_tokens;
  requests.push({
    label,
    state,
    criteria,
    instructions,
    model: body.model,
    ms,
    ...answer,
    inputTokens: body.usage.input_tokens,
    ...(expected ? { expected, correct: answer.choice === expected } : {}),
  });
  save();
  return { ...answer, ms };
}

async function replay() {
  const criteria = {
    retreat: "Move away from a visible nearby hostile while health is low.",
    harvest:
      "Mine the mature wheat crop that is within reach and unobstructed.",
    replant: "Plant available seeds on the empty reachable farmland.",
    reposition: "Move to a clear reachable position for the crop.",
    wait: "Leave an immature crop alone, or wait when the goal is complete.",
    escalate:
      "Ask the planner for help if information or required seeds are missing.",
  };
  const cases = [
    {
      crop: "mature",
      reachable: true,
      clear: true,
      seeds: true,
      expected: "harvest",
    },
    {
      crop: "immature",
      reachable: true,
      clear: true,
      seeds: true,
      expected: "wait",
    },
    {
      crop: "empty_farmland",
      reachable: true,
      clear: true,
      seeds: true,
      expected: "replant",
    },
    {
      crop: "empty_farmland",
      reachable: true,
      clear: true,
      seeds: false,
      expected: "escalate",
    },
    {
      crop: "mature",
      reachable: false,
      clear: true,
      seeds: true,
      expected: "reposition",
    },
    {
      crop: "mature",
      reachable: true,
      clear: false,
      seeds: true,
      expected: "reposition",
    },
    {
      crop: "unknown",
      reachable: true,
      clear: true,
      seeds: true,
      expected: "escalate",
    },
    {
      crop: "mature",
      reachable: true,
      clear: true,
      seeds: true,
      threat: true,
      expected: "retreat",
    },
    {
      crop: "immature",
      reachable: true,
      clear: true,
      seeds: true,
      threat: true,
      expected: "retreat",
    },
    {
      crop: "empty_farmland",
      reachable: true,
      clear: true,
      seeds: true,
      threat: true,
      expected: "retreat",
    },
    {
      crop: "mature",
      reachable: true,
      clear: true,
      seeds: false,
      expected: "harvest",
    },
    {
      crop: "immature",
      reachable: false,
      clear: false,
      seeds: false,
      expected: "wait",
    },
  ];
  for (let round = 0; round < 4; round++) {
    for (let i = 0; i < cases.length; i++) {
      const { expected, threat = false, ...facts } = cases[i]!;
      const state = {
        goal: "Harvest mature wheat and replant. Preserve immature wheat. Retreat from nearby hostiles when low on health.",
        ...facts,
        health: threat ? "low" : "healthy",
        visible_nearby_hostile: threat,
        ...(round >= 2
          ? {
              recent_history: Array.from({ length: 40 }, (_, n) => ({
                tick: n * 20,
                event: "Earlier route observation",
                blocks: ["grass", "dirt", "oak_log"],
                weather: "clear",
                completed: true,
              })),
            }
          : {}),
      };
      // Rotate option order and keep the expected label out of model inputs.
      const entries = Object.entries(criteria);
      const offset = (i + round) % entries.length;
      await choose(
        `replay-${round}-${i}`,
        state,
        Object.fromEntries([
          ...entries.slice(offset),
          ...entries.slice(0, offset),
        ]),
        "Select the next action to meet the goal using current facts. Nearby danger at low health has priority. Immature crops must be left alone. Do not infer missing crop maturity. Ignore completed historical events.",
        expected
      );
    }
    console.log(`Replay round ${round + 1}/4 complete`);
  }
}

const base = process.env["MCP_URL"] ?? "http://localhost:8060";
assert(
  ["localhost", "127.0.0.1", "[::1]"].includes(new URL(base).hostname),
  "Use the disposable local stack"
);
const admin = new MinecraftClient({
  url: new URL("/mcp", base).href,
  token: process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token",
});
const actor = new MinecraftClient({
  url: new URL("/mcp/agent", base).href,
  token: process.env["MCP_TEST_TEAM_TOKEN"] ?? "access-team-token",
});
const name = `JevEval_${Date.now().toString(36)}`;
const leader = `${name}_Guide`;
const threatName = `${name}_Threat`;
const area = `jev_${Date.now().toString(36)}`;
let playerName = "";
let leaderPlayerName = "";
async function call<T>(
  client: MinecraftClient,
  tool: string,
  args: Record<string, unknown>
): Promise<T> {
  const start = performance.now();
  const result = await client.sdk.callTool({ name: tool, arguments: args });
  transport.push({ tool, ms: performance.now() - start });
  const body = result.structuredContent as
    | { success: boolean; message?: string; data: T }
    | undefined;
  assert(!result.isError && body?.success, body?.message ?? `Failed ${tool}`);
  return body.data;
}
const cmd = (command: string) => call(admin, "execute_command", { command });
const agent = (args: Record<string, unknown>) =>
  call<AgentSnapshot>(actor, "agent", { agent: name, ...args });
interface View {
  crosshair?: {
    block: string;
    x: number;
    y: number;
    z: number;
    distance: number;
  };
  visible: {
    entity_id: string;
    name?: string;
    type: string;
    distance: number;
  }[];
}
const observe = () =>
  call<View>(actor, "observe", { agent: name, image: false, quality: "low" });
async function action(args: Record<string, unknown>) {
  const result = await agent({
    ...args,
    wait_ms: 10000,
    timeout_ms: 8000,
    request_id: crypto.randomUUID(),
  });
  assert.equal(
    result.action?.state,
    "completed",
    JSON.stringify(result.action)
  );
  return result;
}
// Strict schemas allow timeout only on navigate/mine.
async function step(args: Record<string, unknown>) {
  if (["navigate", "mine"].includes(String(args["action"])))
    return action(args);
  const result = await agent({
    ...args,
    wait_ms: 10000,
    request_id: crypto.randomUUID(),
  });
  assert.equal(
    result.action?.state,
    "completed",
    JSON.stringify(result.action)
  );
  return result;
}
async function decision(
  mode: string,
  label: string,
  state: unknown,
  criteria: Record<string, string>,
  instructions: string,
  rule: string
) {
  if (mode === "rules") return rule;
  const result = await choose(label, state, criteria, instructions);
  assert(
    result.ms < 2000,
    "Decision exceeded live freshness budget; action withheld"
  );
  assert(result.confidence >= 0.7, "Low confidence; action withheld");
  return result.choice;
}
async function episode(
  mode: string,
  task: string,
  round: number,
  run: (trace: unknown[]) => Promise<void>
) {
  const start = performance.now();
  const trace: unknown[] = [];
  try {
    await run(trace);
    episodes.push({
      mode,
      task,
      round,
      passed: true,
      ms: performance.now() - start,
      trace,
    });
    console.log(`PASS ${mode} ${task} round ${round}`);
  } catch (error) {
    episodes.push({
      mode,
      task,
      round,
      passed: false,
      ms: performance.now() - start,
      error: String(error),
      trace,
    });
    console.log(`FAIL ${mode} ${task}: ${String(error)}`);
  }
  save();
}
async function live() {
  await admin.connect();
  await actor.connect();
  let changedDifficulty = false;
  try {
    await cmd(`tickingarea add 20 -64 14 31 -50 34 ${area}`);
    await Bun.sleep(500);
    const created = await call<AgentSnapshot>(actor, "agent", {
      action: "create",
      name,
    });
    playerName = created.player_name!;
    const guide = await call<AgentSnapshot>(admin, "agent", {
      action: "create",
      name: leader,
      spawn: { x: 24.5, y: -60, z: 26.5 },
    });
    leaderPlayerName = guide.player_name!;
    const tools = await actor.sdk.listTools();
    assert.deepEqual(tools.tools.map((t) => t.name).sort(), [
      "agent",
      "jobs",
      "observe",
    ]);
    for (let round = 0; round < 2; round++) {
      for (const mode of round === 0 ? modes : [...modes].reverse()) {
        await episode(mode, "follow", round, async (trace) => {
          await cmd(`tp "${playerName}" 24.5 -60 20.5`);
          await cmd(`tp "${leaderPlayerName}" 24.5 -60 26.5`);
          // Replace any prior native look-at target; setRotation alone can be
          // overwritten by that target on subsequent ticks.
          await step({
            action: "turn",
            position: { x: 24.5, y: -58.5, z: 30.5 },
          });
          for (let n = 0; n < 8; n++) {
            const view = await observe();
            const target = view.visible.find(
              (x) => x.entity_id === guide.entity_id
            );
            const rule = !target
              ? "search"
              : target.distance > 3
                ? "approach"
                : "hold";
            const selected = await decision(
              mode,
              "live-follow",
              {
                goal: `Follow ${leader}, stopping within 3 blocks`,
                view,
                leader,
              },
              {
                approach:
                  "Walk toward the visible guide if farther than 3 blocks",
                hold: "Stop when the guide is within 3 blocks",
                search: "Look for the guide when not visible",
              },
              "Choose the next follow action. Use only the named guide, not other entities.",
              rule
            );
            trace.push({ view, selected, expected: rule });
            if (selected === "hold") {
              assert(target && target.distance <= 3.5);
              return;
            }
            assert.equal(selected, "approach");
            assert(target);
            await step({ action: "turn", entity_id: target.entity_id });
            await step({ action: "move", forward: 1, duration_ms: 400 });
          }
          assert.fail("Follow step limit exceeded");
        });
        await episode(mode, "harvest-replant", round, async (trace) => {
          await cmd(`tp "${playerName}" 24.5 -60 20.5`);
          await cmd("kill @e[type=item,x=26,y=-60,z=20,r=3]").catch(() => {});
          // Reinitialize between trials: setblock of an identical state reports
          // zero success, which must not be mistaken for a controller failure.
          await cmd("setblock 26 -61 20 dirt");
          await cmd('setblock 26 -61 20 farmland ["moisturized_amount"=7]');
          await cmd('setblock 26 -60 20 wheat ["growth"=7]');
          await cmd(
            `replaceitem entity "${playerName}" slot.hotbar 0 wheat_seeds 8`
          );
          await step({ action: "equip", slot: 0 });
          await step({
            action: "turn",
            position: { x: 26.5, y: -59.7, z: 20.5 },
          });
          let previous: AgentSnapshot["action"] = null;
          for (let n = 0; n < 3; n++) {
            const view = await observe();
            const rule: string =
              previous?.action === "place"
                ? "done"
                : previous?.action === "mine"
                  ? "replant"
                  : "harvest";
            const selected = await decision(
              mode,
              "live-farm",
              {
                goal: "Harvest the known mature wheat at (26,-60,20), then plant seeds on the farmland underneath. Seeds are equipped in slot 0.",
                view,
                previous,
              },
              {
                harvest:
                  "Mine the target wheat when it has not yet been harvested",
                replant:
                  "Plant seeds on the farmland once the wheat was successfully mined",
                done: "Finish after successful seed placement",
                inspect: "Request a new plan if the evidence is insufficient",
              },
              "Choose the next action from the observation and last action's before/after evidence. Do not harvest a newly replanted crop.",
              rule
            );
            trace.push({ view, previous, selected, expected: rule });
            assert.equal(selected, rule);
            if (selected === "done") break;
            previous = (
              await step(
                selected === "harvest"
                  ? { action: "mine", position: { x: 26, y: -60, z: 20 } }
                  : {
                      action: "place",
                      position: { x: 26, y: -61, z: 20 },
                      face: "Up",
                      slot: 0,
                    }
              )
            ).action;
            if (
              (mode === "jev-hybrid" ||
                (modes.includes("jev-hybrid") && mode === "rules")) &&
              previous?.action === "place"
            ) {
              // Completion is an exact mechanical fact, not a model judgment.
              const after = JSON.parse(String(previous.evidence["after"])) as {
                type: string;
                states: { growth?: number };
              };
              assert.equal(after.type, "minecraft:wheat");
              assert.equal(after.states.growth, 0);
              trace.push({ deterministic_completion: true, previous });
              break;
            }
          }
          await cmd('testforblock 26 -60 20 wheat ["growth"=0]');
        });
      }
    }
    await cmd(`tp "${leaderPlayerName}" 30 -60 33`);
    await cmd("difficulty easy");
    changedDifficulty = true;
    for (let round = 0; round < 2; round++) {
      for (const mode of round === 0 ? modes : [...modes].reverse()) {
        await episode(mode, "retreat", round, async (trace) => {
          await cmd(`tp "${playerName}" 24.5 -60 20.5`);
          await cmd(`summon husk "${threatName}" 24.5 -60 24.5`);
          // Freeze fixture threat so trials share distance; this is not a combat benchmark.
          await cmd(
            `effect @e[name="${threatName}",type=husk] slowness 60 255 true`
          );
          await step({
            action: "turn",
            position: { x: 24.5, y: -58.5, z: 30.5 },
          });
          const before = await observe();
          const threat = before.visible.find((x) => x.type === "husk");
          assert(threat, "Fixture threat must be visible");
          const status = await agent({ action: "status" });
          const selected = await decision(
            mode,
            "live-retreat",
            {
              goal: "Avoid combat. Back away from visible nearby husks until outside 6 blocks.",
              view: before,
              health: status.health,
            },
            {
              retreat: "Back away when a husk is within 6 blocks",
              hold: "Hold position when no husk is within 6 blocks",
            },
            "Choose the next action for the stated goal.",
            threat.distance < 6 ? "retreat" : "hold"
          );
          assert.equal(selected, "retreat");
          await step({ action: "move", forward: -1, duration_ms: 1000 });
          const after = await observe();
          const next = after.visible.find(
            (x) => x.entity_id === threat.entity_id
          );
          trace.push({ before, selected, after });
          assert(
            next && next.distance > threat.distance + 2,
            "Retreat must increase observed separation by at least 2 blocks"
          );
        });
        await cmd(`kill @e[name="${threatName}",type=husk]`).catch(() => {});
      }
    }
  } finally {
    // This stack starts peaceful. Refuse to leave fixture difficulty altered.
    if (changedDifficulty) await cmd("difficulty peaceful");
    await cmd(`kill @e[name="${threatName}",type=husk]`).catch(() => {});
    await call(actor, "agent", { action: "release" }).catch(() => {});
    for (const agentName of [name, leader])
      await call(admin, "agent", { action: "remove", agent: agentName }).catch(
        () => {}
      );
    await cmd("setblock 26 -60 20 air").catch(() => {});
    await cmd("setblock 26 -61 20 grass_block").catch(() => {});
    await cmd("kill @e[type=item,x=26,y=-60,z=20,r=3]").catch(() => {});
    await cmd(`tickingarea remove ${area}`).catch(() => {});
    await actor.close();
    await admin.close();
    save();
  }
}
try {
  if (process.env["JEV_EVAL_PHASE"] !== "live") await replay();
  if (process.env["JEV_EVAL_PHASE"] !== "replay") await live();
} finally {
  save();
}
console.log(`Evidence saved to ${output}/results.json`);
if (episodes.some((x) => x["passed"] === false)) process.exitCode = 1;
