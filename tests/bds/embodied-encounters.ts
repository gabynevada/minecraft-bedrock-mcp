/** Run on a fresh local-test-world stack only. One survival player per case.
 * The fixture owns setup, injection and scoring. Only first-person data
 * and controls enter the controller. JSON lines on stdout retain failures. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
import { EmbodiedAgentController } from "../../src/controller/embodied/controller.js";
import {
  PlayerClient,
  type Frame,
} from "../../src/controller/embodied/transport.js";
import {
  configuredJev,
  configuredJevModel,
  type DecisionProvider,
} from "../../src/controller/jev.js";
import { McpTestClient } from "../helpers/mcp-client.js";

const paid = process.argv.includes("--paid");
assert(
  paid !== process.argv.includes("--scripted"),
  "Choose --paid or --scripted"
);
const model = paid ? configuredJevModel() : "scripted";
const provider: DecisionProvider = paid
  ? configuredJev()
  : {
      choose: async () => ({ choice: "listen", confidence: 1 }),
    };
// The key belongs to this process only, never to the bridge or compose.
delete process.env["TYPESAFE_API_KEY"];
const stack = Bun.spawnSync([
  "docker",
  "compose",
  "-f",
  "docker-compose.bds-e2e.yml",
  "ps",
  "--status",
  "running",
  "--services",
]);
assert.equal(stack.exitCode, 0);
assert.match(stack.stdout.toString(), /^bridge$/m);
assert.match(stack.stdout.toString(), /^minecraft-bedrock$/m);

const escapeChecks = process.argv.includes("--escape-checks");
const positionChecks = process.argv.includes("--position-checks");
const recoveryChecks = process.argv.includes("--recovery-checks");
const cameraChecks = process.argv.includes("--camera-checks");
const impactChecks = process.argv.includes("--impact-checks");
const stagedChecks =
  positionChecks || recoveryChecks || cameraChecks || impactChecks;
assert(
  [
    escapeChecks,
    positionChecks,
    recoveryChecks,
    cameraChecks,
    impactChecks,
  ].filter(Boolean).length <= 1,
  "Choose one check suite"
);
const checking = escapeChecks || stagedChecks;
assert(!checking || !paid, "Movement checks require --scripted");
const approach = positionChecks
  ? ([
      [-1, 3.4],
      [1, 3.4],
    ] as const)
  : ([[0, 4]] as const);
const encounters = recoveryChecks
  ? ([
      ["delayed", [[0, 4]]],
      ["single", [[0, 4]]],
      [
        "group",
        [
          [0, 4],
          [1.5, 8],
        ],
      ],
    ] as const)
  : checking
    ? ([
        ["open", approach],
        ["wall", approach],
      ] as const)
    : ([
        ["side", [[2, 0]]],
        [
          "pair",
          [
            [-1, 2],
            [1, 2],
          ],
        ],
        ["rear", [[0, -2]]],
        ["pillar", [[0, 3]]],
        ["front", [[0, 2]]],
        [
          "split",
          [
            [0, 2],
            [0, -2],
          ],
        ],
        ["steep", [[0, 2]]],
        ["diagonal", [[-2, 3]]],
        [
          "wide",
          [
            [-2, 3.5],
            [2, 3.5],
          ],
        ],
        ["opening", [[0, 3]]],
        [
          "pincer",
          [
            [-1, 2],
            [1, -2],
          ],
        ],
      ] as const);
const impactSetup = [
  [0, 2.8],
  [6, 0],
] as const;
const scenarios = impactChecks
  ? ([
      ["still", impactSetup],
      ["side_push", impactSetup],
      ["rear_push", impactSetup],
    ] as const)
  : cameraChecks
    ? ([
        ["ahead", [[0, 2.75]]],
        ["aside", [[0, 2.75]]],
      ] as const)
    : encounters;
const base = "http://localhost:8060";
const admin = new McpTestClient(
  base,
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const nonce = randomUUID().slice(0, 6);
const area = "trial" + nonce;
const selected = process.argv
  .find((arg) => arg.startsWith("--cases="))
  ?.slice(8)
  .split(",");
const cases = scenarios.filter(([scenario]) =>
  scenario === "wide"
    ? !paid && selected?.includes(scenario)
    : !selected || selected.includes(scenario)
);
assert(
  !selected || selected.length === cases.length,
  "Unknown or duplicate scenario"
);
const repeats = Number(
  process.argv.find((arg) => arg.startsWith("--repeats="))?.slice(10) ?? 1
);
assert(
  Number.isInteger(repeats) && repeats > 0 && repeats * cases.length <= 10,
  "Choose up to ten encounters per world"
);
const actors = Array.from({ length: repeats }, () => cases)
  .flat()
  .map(([scenario, offsets], i) => ({
    scenario,
    trial: Math.floor(i / cases.length) + 1,
    offsets,
    maxCalls: scenario === "opening" || scenario === "pincer" ? 3 : 4,
    name: "P" + nonce + i,
    tag: "mob" + nonce + i,
    token: randomUUID(),
    x: 24 + 32 * (i % 3),
    z: 24 + 32 * Math.floor(i / 3),
  }));
const requestCap = actors.reduce((n, a) => n + a.maxCalls, 0);
assert(!paid || requestCap <= 38, "Choose at most 38 paid requests per world");
const plan = {
  objective: "survive",
  proactive_reposition: stagedChecks || process.argv.includes("--proactive"),
  max_actions: cameraChecks ? 2 : 32,
  duration_ms: 16000,
};
const log = (data: unknown) => console.log(JSON.stringify(data));
async function call<T>(tool: string, args: Record<string, unknown>) {
  const r = await admin.callTool(tool, args);
  assert(!r.isError, tool + " " + r.text.slice(0, 200));
  return (r.raw.result!["structuredContent"] as { data: T }).data;
}
const run = (command: string) => call("execute_command", { command });
// Bedrock rejects a second fill when the opening is already clear.
const remainingPillars = new Set<string>();
async function bind(players: Record<string, { token: string }>) {
  const child = Bun.spawn(
    [".agents/skills/local-test-world/scripts/bds.sh", "bridge"],
    {
      env: {
        ...process.env,
        MCP_AGENT_MODE: "manual",
        MCP_PLAYER_CREDENTIALS: JSON.stringify(players),
        TYPESAFE_API_KEY: "",
      },
      stdout: "ignore",
      stderr: "inherit",
    }
  );
  assert.equal(await child.exited, 0);
}
let calls = 0;
let stop = false;
async function encounter({
  scenario,
  trial,
  offsets,
  maxCalls,
  name,
  tag,
  token,
  x,
  z,
}: (typeof actors)[number]) {
  const t0 = performance.now();
  const report = (event: string, details: Record<string, unknown> = {}) =>
    log({
      scenario,
      trial,
      event,
      ms: Math.round(performance.now() - t0),
      ...details,
    });
  const ready = Promise.withResolvers<void>();
  let sawHusk = false;
  let started = false,
    tokens = 0;
  const begin = () => {
    if (paid) calls++;
    assert(calls <= requestCap);
    started = true;
    ready.resolve();
    report("decision_start");
  };
  const tracked: DecisionProvider = {
    reportsDispatch: provider.reportsDispatch ?? false,
    choose: async (state, offers, signal, context) => {
      if (stop) throw new Error("EVALUATION_STOPPED");
      assert.doesNotMatch(
        JSON.stringify(state),
        /"(?:agent_id|position|entity_id|generation|fingerprint|camera|rotation|x|y|z)"\s*:/
      );
      assert(context);
      if (!provider.reportsDispatch) begin();
      const before = performance.now();
      try {
        const answer = await provider.choose(state, offers, signal, {
          ...context,
          onDispatch: () => {
            context.onDispatch?.();
            begin();
          },
        });
        tokens += answer.inputTokens ?? 0;
        report("answer", {
          model: answer.model,
          choice: answer.choice,
          tokens: answer.inputTokens,
          latency: Math.round(performance.now() - before),
        });
        return answer;
      } catch (error) {
        const reason = error instanceof Error ? error.message : "ERROR";
        report("provider_error", { reason });
        // An urgent player observation can cancel a pending decision.
        if (!signal.aborted) stop = true;
        throw error;
      }
    },
  };
  const player = new PlayerClient(base + "/mcp/player", token);
  const abort = new AbortController();
  let gait: string | undefined;
  let turns = 0,
    moves = 0;
  let pursuers: number | undefined;
  let cameraStaged = false;
  let hiddenAfterStrike: boolean | undefined;
  const traceView = (f: Frame, source: "receipt" | "observe") => {
    const { health, pitch, visible, crosshair_entity, events } = f.view;
    if (cameraStaged && hiddenAfterStrike === undefined)
      hiddenAfterStrike =
        pitch > 50 &&
        crosshair_entity?.type !== "husk" &&
        !visible.some((e) => e.type === "husk");
    if (
      recoveryChecks &&
      moves === (scenario === "delayed" ? 2 : 4) &&
      pursuers === undefined &&
      crosshair_entity?.type === "husk" &&
      crosshair_entity.in_reach
    )
      pursuers = visible.filter(
        (e) => e.type === "husk" && e.distance <= 6
      ).length;
    sawHusk ||= visible.some((e) => e.type === "husk");
    report("view", {
      source,
      health,
      pitch,
      on_ground: f.view.on_ground,
      visible_floor_ahead: f.view.visible_floor_ahead,
      blocks: pitch > 35 ? f.view.blocks : undefined,
      crosshair: f.view.crosshair,
      visible,
      crosshair_entity,
      damage: events.filter((e) => e.kind === "damage"),
    });
  };
  const controller = new EmbodiedAgentController(
    {
      observe: async (signal) => {
        const f = await player.observe(signal);
        traceView(f, "observe");
        return f;
      },
      act: async (command, onObservation) => {
        report("act", { command });
        let inline: Frame | undefined;
        let afterMs: number | undefined;
        const receipt = await player.act(
          command,
          onObservation
            ? (f, delay) => {
                inline = f;
                afterMs = delay;
                onObservation(f, delay);
              }
            : undefined
        );
        report("receipt", {
          tool: command.tool,
          receipt: receipt === "completed" ? "completed" : "failed",
          reason:
            receipt === "NO_TARGET" || receipt === "ACTION_REJECTED"
              ? receipt
              : undefined,
          observation_after_ms: afterMs,
        });
        if (inline) traceView(inline, "receipt");
        if (checking && receipt === "completed") {
          if (cameraChecks && command.tool === "attack" && !cameraStaged) {
            // Let knockback settle, then reproduce a steep post-hit view.
            // Only the ahead case can be recovered by changing pitch.
            await Bun.sleep(550);
            const pitch = 58;
            assert.equal(
              await player.act({ tool: "look", args: { yaw: 0, pitch } }),
              "completed"
            );
            const offset = scenario === "ahead" ? "~ -60 ~3.7" : "~3.7 -60 ~";
            await run(`execute at ${name} run tp @e[tag=${tag}] ${offset}`);
            cameraStaged = true;
            report("stage_camera", { pitch, offset });
          }
          if (command.tool === "move") {
            gait = command.args.gait;
            if (escapeChecks) abort.abort();
            // Reproduce a persistent pursuer on the straight route. The
            // controller only sees these staged mobs after turning back.
            if (recoveryChecks && ++moves % 2 === 0) {
              const place = (index: number, dx: number, dz: number) =>
                run(
                  `execute at ${name} run tp @e[type=husk,name="${tag}_${index}"] ~${dx} -60 ~${dz}`
                );
              await place(
                0,
                0,
                moves === 2 && scenario !== "delayed" ? 4 : 2.8
              );
              if (moves === 4 && scenario === "group") await place(1, 1.5, 3.5);
            }
          }
          if (scenario === "delayed" && command.tool === "attack")
            abort.abort();
          if (positionChecks && command.tool === "look" && ++turns === 2)
            abort.abort();
        }
        return receipt;
      },
    },
    tracked
  );
  const remaining = async () =>
    (await call<{ count: number }>("entities", { op: "query", tags: [tag] }))
      .count;
  await player.connect();
  try {
    await run(`tp ${name} ${x + 0.5} -60 ${z + 0.5} 0 0`);
    if (scenario === "wall")
      await run(`fill ${x} -60 ${z - 1} ${x} -58 ${z - 1} stone`);
    if (escapeChecks || recoveryChecks) {
      await run("damage " + name + (escapeChecks ? " 14" : " 15"));
      await Bun.sleep(900);
    }
    if (!escapeChecks) await run("give " + name + " iron_sword 1");
    const pillar = `${x} -60 ${z + 1} ${x} -58 ${z + 1}`;
    if (scenario === "pillar" || scenario === "opening") {
      await run(`fill ${pillar} stone`);
      remainingPillars.add(pillar);
    }
    const initialPitch = impactChecks ? 12 : scenario === "steep" ? -48 : 0;
    if (initialPitch)
      assert.equal(
        await player.act({
          tool: "look",
          args: { yaw: 0, pitch: initialPitch },
        }),
        "completed"
      );
    const initial = await player.observe(abort.signal);
    assert.equal(
      initial.view.health,
      escapeChecks ? 6 : recoveryChecks ? 5 : 20
    );
    assert(Math.abs(initial.view.pitch - initialPitch) < 3);
    assert.equal(
      initial.inventory.slots.some((s) => s.type === "minecraft:iron_sword"),
      !escapeChecks
    );
    await run("difficulty normal");
    const spawn = async () => {
      for (const [index, [dx, dz]] of offsets.entries()) {
        report("spawn_start");
        const location = `${x + 0.5 + dx} -60 ${z + 0.5 + dz}`;
        if (stagedChecks) {
          // Immobilize each husk before bringing it near the player. The
          // first spawn can otherwise close the gap during the second.
          const mob = tag + "_" + index;
          const target = `@e[type=husk,name="${mob}"]`;
          // A random baby jockey can mount the other husk and erase the
          // intended flank before the first observation, despite slowness.
          await run(
            `summon husk ${x + dx} -60 ${z + 10} 0 0 minecraft:as_adult "${mob}"`
          );
          await run(`tag ${target} add ${tag}`);
          await run(`effect ${target} slowness 30 255 true`);
          await run(`tp ${target} ${location}`);
        } else await run(`summon husk "${tag}" ${location}`);
        report("spawn_end");
      }
      if (!stagedChecks)
        await run(`tag @e[type=husk,name="${tag}"] add ${tag}`);
      const spawned = await remaining();
      assert.equal(spawned, offsets.length);
      return spawned;
    };
    // Hold the flanks in view to exercise the route decision independently
    // of pursuit speed. Natural encounters still spawn during deliberation.
    const staged =
      stagedChecks || scenario === "wide" ? await spawn() : undefined;
    if (impactChecks) {
      // No controller actions during measurement. Move only the second,
      // slowed husk. The first remains at a fixed point straight ahead.
      const sample = async () => {
        const frame = await player.observe(abort.signal);
        traceView(frame, "observe");
        return frame.view;
      };
      const aimed = (v: Frame["view"]) =>
        v.crosshair_entity?.type === "husk" && v.crosshair_entity.in_reach;
      const before = await sample();
      const offset =
        scenario === "rear_push"
          ? [0, -1.35]
          : scenario === "side_push"
            ? [1.35, 0]
            : [5, 0];
      await run(
        `tp @e[type=husk,name="${tag}_1"] ${x + 0.5 + offset[0]!} -60 ${z + 0.5 + offset[1]!}`
      );
      const views = [];
      for (let i = 0; i < 4; i++) views.push(await sample());
      const damaged = views.some((v) => (v.health ?? 20) < 20);
      const airborne = views.some((v) => v.on_ground === false);
      const passed =
        before.health === 20 &&
        before.on_ground === true &&
        aimed(before) &&
        (scenario === "still"
          ? !damaged && !airborne && views.every(aimed)
          : damaged && airborne);
      report("impact_check", {
        passed,
        damaged,
        airborne,
        lost_aim: views.some((v) => !aimed(v)),
        max_pitch_change: Math.max(
          ...views.map((v) => Math.abs(v.pitch - before.pitch))
        ),
        aimed_at_end: aimed(views[views.length - 1]!),
      });
      return passed;
    }
    const work = controller.run(
      { ...plan, max_model_calls: maxCalls },
      abort.signal
    );
    try {
      if (staged === undefined) {
        await Promise.race([work, ready.promise]);
        if (!started) throw new Error("NO_DECISION");
      }
      const spawned = staged ?? (await spawn());
      if (scenario === "opening") {
        await run(`fill ${pillar} air replace stone`);
        remainingPillars.delete(pillar);
        report("pillar_removed");
      }
      const result = await work;
      const status = await call<AgentSnapshot>("agent", {
        action: "status",
        agent: name,
      });
      const enemies = await remaining();
      const alive = status.lifecycle === "alive";
      if (checking) {
        if (cameraChecks) {
          const { view } = await player.observe(abort.signal);
          const inView = view.visible.some(
            (e) => e.type === "husk" && e.distance <= 4.5
          );
          const passed =
            alive &&
            hiddenAfterStrike === true &&
            enemies === 1 &&
            result.model_calls === 0 &&
            result.attack_attempts === 1 &&
            result.attack_failures === 0 &&
            result.camera_recoveries === 1 &&
            Math.abs(view.pitch - 15) < 2 &&
            Math.abs(status.rotation?.y ?? 180) < 2 &&
            inView === (scenario === "ahead") &&
            result.threats_reacquired === Number(inView);
          report("camera_check", {
            passed,
            hiddenAfterStrike,
            inView,
            pitch: view.pitch,
            alive,
            enemies,
            result,
          });
          return passed;
        }
        if (recoveryChecks) {
          const delayed = scenario === "delayed";
          const passed =
            alive &&
            moves === (delayed ? 2 : 4) &&
            pursuers === offsets.length &&
            result.retreat_turns === (delayed ? 1 : 2) &&
            result.attack_attempts === (scenario === "group" ? 0 : 1) &&
            result.retreat_counters === (scenario === "single" ? 1 : 0) &&
            result.attack_failures === 0 &&
            result.reason === (delayed ? "CANCELLED" : "RETREAT_STALLED");
          report("recovery_check", { alive, moves, pursuers, passed, result });
          return passed;
        }
        assert(status.position);
        const sideways = Math.abs(status.position.x - x - 0.5);
        const away = z + 0.5 - status.position.z;
        if (positionChecks) {
          const facing = Math.abs(status.rotation?.y ?? 180);
          const passed =
            alive &&
            enemies === 2 &&
            result.position_checks === 1 &&
            turns === 2 &&
            facing < 15 &&
            (scenario === "wall"
              ? !gait && Math.hypot(sideways, away) < 0.5
              : result.reposition_moves === 1 && gait === "sprint" && away > 1);
          report("position_check", {
            alive,
            enemies,
            gait,
            facing,
            turns,
            sideways,
            away,
            passed,
            result,
          });
          return passed;
        }
        const passed =
          alive &&
          sawHusk &&
          !!gait &&
          (scenario === "wall"
            ? sideways > 0.5 && away > 0
            : gait === "sprint" && away > 1);
        report("escape_check", {
          alive,
          sawHusk,
          gait,
          sideways,
          away,
          passed,
          result,
        });
        return passed;
      }
      const cleared = alive && enemies === 0;
      report("result", {
        spawned,
        sawHusk,
        alive,
        hp: status.health,
        enemies,
        cleared,
        tokens,
        result,
      });
      assert.equal(result.input_tokens, tokens);
      return cleared;
    } finally {
      abort.abort();
      await work;
    }
  } finally {
    await player.close();
    await run("difficulty peaceful");
    if (scenario === "wall")
      await run(`fill ${x} -60 ${z - 1} ${x} -58 ${z - 1} air replace stone`);
  }
}

const bindings: Record<string, { token: string }> = {};
let passed = 0,
  executed = 0;
log({
  event: "plan",
  plan,
  model,
  requestCap: paid ? requestCap : 0,
  repeats,
  escapeChecks,
  positionChecks,
  recoveryChecks,
  cameraChecks,
  impactChecks,
  scenarios: actors.map((a) => [a.scenario, a.offsets, a.maxCalls]),
});
await admin.connect();
try {
  await run("tickingarea add 16 -64 16 95 -45 127 " + area + " true");
  await run("gamerule naturalregeneration false");
  await run("gamerule domobspawning false");
  for (const { name, x, z, token } of actors) {
    const status = await call<AgentSnapshot>("agent", {
      action: "create",
      name,
      spawn: { x: x + 0.5, y: -60, z: z + 0.5 },
    });
    assert(status.agent_id);
    bindings[status.agent_id] = { token };
  }
  await call("agent", { action: "release" });
  await bind(bindings);
  // Binding credentials at the bridge alone does not mark a character as
  // player-controlled in the pack. Register all before idle suspension.
  for (const actor of actors) {
    const player = new PlayerClient(base + "/mcp/player", actor.token);
    await player.connect();
    try {
      const initial = await player.observe(new AbortController().signal);
      assert.equal(initial.view.name, actor.name);
    } finally {
      await player.close();
    }
  }
  for (const actor of actors) {
    executed++;
    try {
      if (await encounter(actor)) passed++;
    } catch (error) {
      log({
        event: "incomplete",
        scenario: actor.scenario,
        trial: actor.trial,
      });
      throw error;
    }
    if (stop) break;
  }
} finally {
  log({
    event: "summary",
    executed,
    ...(checking ? { passed } : { cleared: passed }),
    calls,
    unexecuted: actors.length - executed,
  });
  try {
    for (const agent_id of Object.keys(bindings))
      await call("agent", { action: "remove", agent_id });
    for (const pillar of remainingPillars)
      await run(`fill ${pillar} air replace stone`);
    await run("gamerule naturalregeneration true");
    await run("gamerule domobspawning true");
    await run("tickingarea remove " + area);
  } finally {
    await admin.close();
    await bind({});
  }
}
if (stop || passed < actors.length) process.exitCode = 1;
