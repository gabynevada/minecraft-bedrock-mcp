/** Observational single/pair/trio/wave encounters in the disposable local BDS only. */
import assert from "node:assert/strict";
import { readToolData } from "../helpers/mcp-result.js";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  boundedInteger,
  provenance,
  timed,
  trialSummary,
  object,
} from "../helpers/protect-experiment.js";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
import type { GoalStatus } from "../../src/controller/goals.js";

const admin = new MinecraftClient({
  url: "http://localhost:8060/mcp",
  token: "e2e-token",
});
const actor = new MinecraftClient({
  url: "http://localhost:8060/mcp/agent",
  token: "access-team-token",
});
const id = `${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
  tag = `guardian_wave_${id}`;
const out = process.env["PROTECT_OUTPUT_DIR"] ?? `/tmp/${tag}`;
const decision = "jev";
const scenario = process.env["PROTECT_ENCOUNTER"] ?? "waves";
assert(
  ["single", "pair", "trio", "waves"].includes(scenario),
  "PROTECT_ENCOUNTER must be single, pair, trio, or waves"
);
const offsets =
  scenario === "single" ? [0] : scenario === "pair" ? [0, 2] : [-2, 0, 2];
const defensiveMovement = process.env["PROTECT_DEFENSIVE_MOVEMENT"] !== "false";
const shieldSetting = process.env["PROTECT_SHIELD"] ?? "false";
assert(
  ["true", "false"].includes(shieldSetting),
  "PROTECT_SHIELD must be true or false"
);
const shield = shieldSetting === "true";
const reinforcements = scenario === "waves";
const renderMode = process.env["PROTECT_RENDER"] ?? "measurement";
assert(
  ["measurement", "visual"].includes(renderMode),
  "PROTECT_RENDER must be measurement or visual"
);
const maxModelCalls = boundedInteger(
  process.env["PROTECT_MAX_MODEL_CALLS"],
  60,
  600,
  "PROTECT_MAX_MODEL_CALLS"
);
const windowMs = boundedInteger(
  process.env["PROTECT_WINDOW_MS"],
  45000,
  90000,
  "PROTECT_WINDOW_MS"
);
// Refuse an existing directory: old evidence must never be overwritten.
mkdirSync(out);
const manifest = {
  id,
  created_at: Date.now(),
  provenance: provenance(),
  settings: {
    scenario,
    defensive_movement: defensiveMovement,
    shield,
    shield_followup: true,
    render: renderMode,
    max_model_calls: maxModelCalls,
    observation_window_ms: windowMs,
    difficulty: "normal",
    natural_regeneration: false,
    armor: "iron",
    inventory: [
      "iron_sword",
      "bow",
      "32 arrows",
      "2 healing potions",
      "4 bread",
    ],
  },
};
writeFileSync(`${out}/manifest.json`, JSON.stringify(manifest, null, 2), {
  flag: "wx",
  mode: 0o600,
});
const report: Record<string, unknown> = {
  id,
  started_at: Date.now(),
  decision,
  // Metadata identifies the separately deployed policy; a client cannot
  // override server behavior by changing this label.
  prompt_policy: process.env["PROTECT_POLICY_LABEL"] ?? "established",
  scenario,
  defensive_movement: defensiveMovement,
  shield,
  shield_followup: true,
  initial_enemies: offsets.length,
  reinforcements,
  observation_window_ms: windowMs,
  manifest: `${out}/manifest.json`,
  render: renderMode,
  observer_errors: [],
  samples: [],
  waves: [],
  cleanup: [],
};
const capturedEvents = new Map<string, unknown>();
const save = () => {
  const samples = report["samples"] as Record<string, unknown>[];
  const statuses = [
    report["preflight"],
    samples[samples.length - 1]?.["goal"],
    report["final_goal"],
    object(report["wait_receipt"])["status"],
  ];
  for (const state of statuses) {
    const events = object(object(state)["protection"])["recent_events"];
    if (Array.isArray(events))
      for (const event of events) {
        const id = object(event)["event_id"];
        if (typeof id === "string") capturedEvents.set(id, event);
      }
  }
  report["events"] = [...capturedEvents.values()];
  writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 2), {
    mode: 0o600,
  });
};
async function call<T>(
  client: MinecraftClient,
  name: string,
  args: Record<string, unknown>
): Promise<T> {
  const invoke = () => client.sdk.callTool({ name, arguments: args });
  let response;
  try {
    response = await invoke();
  } catch (e) {
    if (
      !String(e).includes("socket connection was closed") ||
      !(
        args["action"] === "status" ||
        args["action"] === "cancel" ||
        args["op"] === "query" ||
        typeof args["request_id"] === "string"
      )
    )
      throw e;
    response = await invoke();
  }
  return readToolData<T>(
    response,
    (uri) => client.sdk.readResource({ uri }),
    name
  );
}
const cmd = (command: string) => call(admin, "execute_command", { command });
let ward: AgentSnapshot | undefined,
  guardian: AgentSnapshot | undefined,
  goalId: string | undefined;
let monitor: Promise<void> | undefined;
let ticking = false,
  built = false,
  configured = false;
const mobs: string[] = [];
const step = (
  client: MinecraftClient,
  a: AgentSnapshot,
  args: Record<string, unknown>
) =>
  call<AgentSnapshot>(client, "agent", {
    agent_id: a.agent_id,
    ...args,
    ...(args["action"] === "status"
      ? {}
      : { request_id: crypto.randomUUID(), wait_ms: 5000 }),
  });
const status = () =>
  call<GoalStatus>(actor, "agent_goal", { action: "status", goal_id: goalId });
const mobQuery = () =>
  call<{ count: number; entities: unknown[] }>(admin, "entities", {
    op: "query",
    tags: [tag],
  });
async function shot(label: string) {
  const r = await admin.sdk.callTool({
    name: "look",
    arguments: {
      x: 56.5,
      y: -55.5,
      z: 13.5,
      look_at_x: 50.5,
      look_at_y: -58,
      look_at_z: 24,
      quality: "medium",
      distance: 32,
      fov: 90,
    },
  });
  assert(!r.isError, "Encounter image failed");
  let n = 0;
  for (const c of r.content ?? [])
    if (c.type === "image") {
      const path = `${out}/${label}-${++n}.png`;
      writeFileSync(path, Buffer.from(c.data, "base64"));
      console.log(`IMAGE ${path}`);
    }
}
async function spawnWave(wave: number, offsets: number[]) {
  const w = await step(admin, ward!, { action: "status" });
  assert(w.lifecycle === "alive" && w.position, "Ward unavailable before wave");
  const position = w.position;
  const spawnIntervals: unknown[] = [];
  const waveStartedAt = Date.now();
  for (const dx of offsets) {
    const name = `${tag}_${mobs.length}`;
    mobs.push(name);
    const spawn = await timed(() =>
      cmd(
        `summon husk "${name}" ${Math.max(42, Math.min(58, position.x + dx))} -59 ${Math.max(12, Math.min(28, position.z + 4))}`
      )
    );
    spawnIntervals.push({ name, ...spawn.interval });
    await cmd(`tag @e[type=husk,name="${name}"] add ${tag}`);
  }
  (report["waves"] as unknown[]).push({
    wave,
    count: offsets.length,
    started_at: waveStartedAt,
    at: Date.now(),
    spawn_intervals: spawnIntervals,
    finished_monotonic_ms: performance.now(),
    entities: (await mobQuery()).entities,
  });
  console.log(`WAVE ${wave}: ${offsets.length} husks`);
  save();
}
try {
  await Promise.all([admin.connect(), actor.connect()]);
  const players = await call<{ result: unknown[] }>(admin, "world", {
    action: "get_players",
  });
  assert(
    players.result.length === 0,
    "Disposable encounter requires no existing players"
  );
  await cmd(`tickingarea add 40 -64 10 60 -50 30 ${tag}`);
  ticking = true;
  await Bun.sleep(1000);
  // Bounded chunks stay below the inline result limit even when every cell
  // matches air; do not mistake deferred resource delivery for missing data.
  const empty = { count: 0, unknown: 0 };
  for (let z = 10; z <= 30; z += 4) {
    const part = await call<{ count: number; unknown: number }>(
      admin,
      "block_query",
      {
        op: "find",
        from: { x: 40, y: -60, z },
        to: { x: 60, y: -54, z: Math.min(30, z + 3) },
        blockType: "air",
      }
    );
    empty.count += part.count;
    empty.unknown += part.unknown;
  }
  assert(
    empty.unknown === 0 && empty.count === 3087,
    "Arena volume is not entirely known air"
  );
  built = true;
  await cmd("fill 40 -60 10 60 -54 30 glass hollow");
  await cmd("fill 40 -60 10 60 -60 30 stone");
  await cmd("testforblock 50 -60 23 stone");
  await cmd("testforblock 50 -58 23 air");
  ward = await call<AgentSnapshot>(admin, "agent", {
    action: "create",
    name: `Ward_${id}`,
    spawn: { x: 50.5, y: -59, z: 23.5 },
    request_id: crypto.randomUUID(),
  });
  guardian = await call<AgentSnapshot>(actor, "agent", {
    action: "create",
    name: `Guard_${id}`,
    request_id: crypto.randomUUID(),
  });
  report["ward"] = ward;
  report["guardian"] = guardian;
  await cmd(`tp "${guardian.player_name}" 50.5 -59 19.5`);
  configured = true;
  await cmd("difficulty normal");
  await cmd("gamerule naturalregeneration false");
  for (const a of [ward, guardian]) {
    for (const [slot, piece] of [
      ["head", "helmet"],
      ["chest", "chestplate"],
      ["legs", "leggings"],
      ["feet", "boots"],
    ])
      await cmd(
        `replaceitem entity "${a.player_name}" slot.armor.${slot} 0 iron_${piece}`
      );
    await cmd(`gamemode survival "${a.player_name}"`);
  }
  for (const [item, amount, data] of [
    ["iron_sword", 1, 0],
    ["bow", 1, 0],
    ["arrow", 32, 0],
    ["potion", 2, 21],
    ["bread", 4, 0],
  ])
    await cmd(`give "${guardian.player_name}" ${item} ${amount} ${data}`);
  if (shield) {
    await cmd(
      `replaceitem entity "${guardian.player_name}" slot.weapon.offhand 0 shield`
    );
    await cmd(
      `testfor @a[name="${guardian.player_name}",hasitem={item=shield,location=slot.weapon.offhand}]`
    );
    report["shield_equipped_verified"] = true;
  }
  await step(actor, guardian, { action: "turn", yaw: 0, pitch: 0 });
  await call(admin, "world", {
    action: "send_message",
    message: `Guardian trial: ${offsets.length} husk(s)${reinforcements ? ", then 2 reinforcements if the pair survives" : ", no reinforcements"}. Temporary arena at 50, -59, 23.`,
  });
  const g = await call<GoalStatus>(actor, "agent_goal", {
    action: "start",
    agent_id: guardian.agent_id,
    request_id: crypto.randomUUID(),
    goal: {
      type: "protect",
      player_entity_id: ward.entity_id,
      defensive_movement: defensiveMovement,
    },
    decision,
    limits: {
      duration_ms: 90000,
      max_actions: 200,
      max_model_calls: maxModelCalls,
    },
  });
  goalId = g.goal_id;
  monitor = (async () => {
    let waits = 0;
    for (;;) {
      const receipt = await call<GoalStatus>(actor, "agent_goal", {
        action: "wait",
        goal_id: g.goal_id,
        wait_ms: 10000,
      });
      waits++;
      if (["running", "pausing", "cancelling"].includes(receipt.state))
        continue;
      report["wait_receipt"] = {
        received_at: Date.now(),
        waits,
        status: receipt,
      };
      if (receipt.state === "needs_plan")
        assert(
          receipt.protection?.escalation,
          "Escalation must reach the waiting controller"
        );
      save();
      break;
    }
  })().catch((e: unknown) => {
    report["wait_error"] = String(e);
    save();
  });
  let ready = g;
  for (let i = 0; i < 30; i++) {
    ready = await status();
    if (
      (!defensiveMovement || ready.input_tokens > 0) &&
      ready.phase === "watch"
    )
      break;
    assert(ready.state === "running", JSON.stringify(ready));
    await Bun.sleep(200);
  }
  assert(
    (!defensiveMovement || ready.input_tokens > 0) && ready.phase === "watch",
    "Escort preflight failed"
  );
  report["preflight"] = ready;
  if (renderMode === "visual") await shot("before");
  const started = Date.now();
  const startedMonotonic = performance.now();
  report["combat_started_at"] = started;
  report["combat_started_monotonic_ms"] = startedMonotonic;
  await spawnWave(1, offsets);
  let wave2 = false,
    photographed = false;
  while (performance.now() - startedMonotonic < windowMs) {
    const [wardRead, guardianRead, goalRead, enemyRead] = await Promise.all([
      timed(() => step(admin, ward!, { action: "status" })),
      timed(() => step(actor, guardian!, { action: "status" })),
      timed(status),
      timed(mobQuery),
    ]);
    const w = wardRead.value,
      p = guardianRead.value,
      s = goalRead.value,
      enemies = enemyRead.value;
    const elapsed = performance.now() - startedMonotonic;
    const sample = {
      elapsed_ms: elapsed,
      reads: {
        ward: wardRead.interval,
        guardian: guardianRead.interval,
        goal: goalRead.interval,
        enemies: enemyRead.interval,
      },
      atomic: false,
      ward_health: w.health,
      guardian_health: p.health,
      ward_lifecycle: w.lifecycle,
      guardian_lifecycle: p.lifecycle,
      ward_position: w.position,
      guardian_position: p.position,
      enemies_remaining: enemies.count,
      enemies: enemies.entities,
      goal: s,
      native_action: p.action,
    };
    (report["samples"] as unknown[]).push(sample);
    console.log(
      JSON.stringify({
        elapsed_ms: elapsed,
        ward: w.health,
        guardian: p.health,
        enemies: enemies.count,
        phase: s.phase,
        state: s.state,
        reason: s.reason,
        item: s.protection?.selected_item,
        model_calls: s.model_calls,
      })
    );
    save();
    if (s.state !== "running" && !report["controller_stopped"])
      report["controller_stopped"] = {
        elapsed_ms: elapsed,
        state: s.state,
        reason: s.reason,
      };
    if (w.lifecycle !== "alive" || p.lifecycle !== "alive") {
      report["stop_reason"] =
        w.lifecycle !== "alive" ? "WARD_DIED" : "GUARDIAN_DIED";
      break;
    }
    if (!reinforcements && enemies.count === 0)
      report["all_enemies_defeated_at_ms"] ??= elapsed;
    if (renderMode === "visual" && !photographed && elapsed > 4000) {
      photographed = true;
      await shot("combat");
    }
    if (reinforcements && !wave2 && elapsed > 15000) {
      wave2 = true;
      await spawnWave(2, [-2, 2]);
    }
    await Bun.sleep(700);
  }
  report["stop_reason"] ??= "OBSERVATION_WINDOW_COMPLETE";
  report["final_goal"] = await call(actor, "agent_goal", {
    action: "cancel",
    goal_id: goalId,
  });
  await monitor;
  assert(!report["wait_error"], String(report["wait_error"]));
  if (renderMode === "visual") await shot("end");
} catch (e) {
  report["error"] = String(e);
  throw e;
} finally {
  async function clean(label: string, fn: () => Promise<unknown>) {
    try {
      await fn();
      (report["cleanup"] as unknown[]).push({ label, success: true });
    } catch (e) {
      (report["cleanup"] as unknown[]).push({
        label,
        success: false,
        error: String(e),
      });
    }
    save();
  }
  if (goalId)
    await clean("cancel", () =>
      call(actor, "agent_goal", { action: "cancel", goal_id: goalId })
    );
  await monitor;
  for (const name of mobs)
    await clean(`remove ${name}`, async () => {
      await cmd(`tag @e[type=husk,name="${name}"] add ${tag}`).catch(() => {});
      await call(admin, "entities", { op: "remove", tags: [tag] });
    });
  for (const a of [guardian, ward])
    if (a)
      await clean(`remove ${a.player_name}`, () =>
        call(admin, "agent", { action: "remove", agent_id: a.agent_id })
      );
  if (built)
    await clean("encounter drops", async () => {
      for (const type of ["item", "arrow"]) {
        await cmd(
          `tag @e[type=${type},x=40,y=-60,z=10,dx=20,dy=6,dz=20] add ${tag}`
        ).catch(() => {});
      }
      await call(admin, "entities", { op: "remove", tags: [tag] });
    });
  if (configured) {
    await clean("difficulty", () => cmd("difficulty peaceful"));
    await clean("regeneration", () => cmd("gamerule naturalregeneration true"));
  }
  if (built) await clean("arena", () => cmd("fill 40 -60 10 60 -54 30 air"));
  if (ticking)
    await clean("ticking area", () => cmd(`tickingarea remove ${tag}`));
  const closes = await Promise.allSettled([admin.close(), actor.close()]);
  for (const [index, result] of closes.entries())
    if (result.status === "rejected")
      (report["observer_errors"] as unknown[]).push({
        operation: `${index === 0 ? "admin" : "actor"}.close`,
        error: String(result.reason),
      });
  report["summary"] = trialSummary(report);
  report["finished_at"] = Date.now();
  save();
  console.log(`REPORT ${out}/report.json`);
}
