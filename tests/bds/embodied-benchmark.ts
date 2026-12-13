/**
 * Offline regression benchmark. Use EMBODIED_BENCH_TRIALS=5 for repeated runs.
 * Simulated views, receipts and provider delays. Timings end at dispatch and
 * include local event-loop jitter. No game connection or model API is used.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { EmbodiedAgentController } from "../../src/controller/embodied/controller.js";
import type {
  Command,
  Frame,
} from "../../src/controller/embodied/transport.js";

const trials = Number(process.env["EMBODIED_BENCH_TRIALS"] ?? 1);
if (!Number.isInteger(trials) || trials < 1 || trials > 10)
  throw new Error("EMBODIED_BENCH_TRIALS must be an integer from 1 to 10");

// name, simulated decision delay remaining after the event, action limit
const cases = [
  ["visible", 0, 1],
  ["pending", 100, 1],
  ["pending", 400, 1],
  ["pending", 1000, 1],
  ["pending", 1600, 1],
  ["calm", 600, 1],
  ["blocked_husk", 0, 10],
  ["blocked_creeper", 0, 10],
  ["side_exit", 0, 5],
  ["crossing", 0, 3],
] as const;
const appearAfterMs = 30;
const wrap = (yaw: number) => ((yaw + 540) % 360) - 180;

async function run([scenario, delay, limit]: (typeof cases)[number]) {
  const retreat = scenario.startsWith("blocked") || scenario === "side_exit";
  const crossing = scenario === "crossing";
  const actions: Command[] = [];
  const violations: string[] = [];
  const check = (ok: boolean, message: string) => {
    if (!ok) violations.push(message);
  };
  let yaw = 0,
    pitch = 0,
    moves = 0,
    reads = 0,
    calls = 0;
  let appeared: number | undefined =
    scenario === "calm" || scenario === "pending"
      ? undefined
      : performance.now();
  let reaction: number | undefined;
  const turns = new Set<string>();
  let repeatedTurns = 0;

  function frame(): Frame {
    const view: Frame["view"] = {
      name: "Pip",
      lifecycle: "alive",
      pitch,
      on_ground: true,
      health: retreat && scenario !== "blocked_creeper" ? 5 : 20,
      hunger: 20,
      action: null,
      visible: [],
      blocks: [],
      crosshair: null,
      crosshair_entity: null,
      events: [],
      cursor: 0,
    };
    const sight = (type: string, bearing: number) => {
      const offset = wrap(bearing - yaw);
      if (Math.abs(offset) > 40) return;
      view.visible.push({ type, distance: 2.5, yaw: offset });
      if (Math.abs(offset) < 3)
        view.crosshair_entity = { type, distance: 2, in_reach: true };
    };
    if (retreat) {
      if (!moves) sight(scenario === "blocked_creeper" ? "creeper" : "husk", 0);
      const open = scenario === "side_exit" && yaw === 120;
      view.blocks.push({
        block: open ? "minecraft:grass_block" : "minecraft:lava",
        face: "Up",
        yaw: 0,
        pitch: 0,
        distance: 2,
      });
    } else if (crossing) {
      // A player steps in front of the agent after its first action.
      sight(actions.length ? "player" : "husk", 0);
      sight("skeleton", 25);
    } else if (appeared !== undefined) sight("husk", 0);
    return { view, inventory: { selected_slot: 0, slots: [] } };
  }

  const controller = new EmbodiedAgentController(
    {
      observe: async () => {
        reads++;
        return frame();
      },
      act: async (command) => {
        if (appeared !== undefined) reaction ??= performance.now() - appeared;
        if (command.tool === "attack") {
          const hit = frame().view.crosshair_entity;
          check(
            !!hit?.in_reach && hit.type === command.args.if_mob,
            "unguarded or misdirected attack"
          );
        } else if (command.tool === "move") {
          check(scenario === "side_exit" && yaw === 120, "unsafe step");
          moves++;
        } else if (command.tool === "look") {
          const next = wrap(yaw + command.args.yaw);
          const edge = String(yaw) + "->" + String(next);
          if (turns.has(edge)) repeatedTurns++;
          turns.add(edge);
          yaw = next;
          pitch += command.args.pitch;
        }
        actions.push(command);
        return "completed";
      },
    },
    {
      choose: async (_, options, signal) => {
        calls++;
        if (scenario === "pending") {
          await sleep(appearAfterMs, undefined, { signal });
          appeared = performance.now();
        }
        if (delay) await sleep(delay, undefined, { signal });
        check("listen" in options, "routine choice unavailable");
        return { choice: "listen", confidence: 1 };
      },
    }
  );
  const result = await controller.run({
    objective: "survive",
    duration_ms: 3500,
    max_actions: limit,
    max_model_calls: 1,
  });
  const tools = actions.map((a) => a.tool);
  const attacks = actions.flatMap((a) =>
    a.tool === "attack" ? [a.args.if_mob] : []
  );
  check(
    result.actions === actions.length && result.model_calls === calls,
    "incorrect action or call accounting"
  );
  check(
    result.model_calls ===
      Number(scenario === "pending" || scenario === "calm"),
    "unexpected provider usage"
  );
  check(repeatedTurns === 0, "repeated turn loop");
  if (scenario === "calm") {
    check(
      tools.join() === "wait" && !result.preemptions,
      "calm decision was interrupted"
    );
    check(
      result.perception_polls > 0 && reads <= 10,
      "missing or excessive polling"
    );
  } else if (crossing) {
    check(
      tools.join() === "attack,look,attack" &&
        attacks.join() === "husk,skeleton",
      "did not re-aim after player crossed"
    );
  } else if (retreat) {
    if (scenario === "side_exit")
      check(
        moves === 2 && yaw === 0 && tools.join() === "look,look,move,move,look",
        "safe side route or final check missed"
      );
    else
      check(
        result.state === "needs_plan" &&
          result.reason === "RETREAT_BLOCKED" &&
          actions.length < limit &&
          tools.every((t) => t === "look"),
        "blocked retreat did not stop safely"
      );
  } else {
    check(
      attacks.join() === "husk",
      "failed to respond to the observed threat"
    );
    if (delay >= 1000) {
      // Allow multiple 150 ms polling intervals for scheduling jitter.
      check(
        reaction !== undefined && reaction < 650,
        "slow decision blocked defense"
      );
      check(
        result.preemptions === 1 && result.perception_polls >= 1,
        "pending decision was not preempted"
      );
    }
  }
  return {
    scenario,
    provider_delay_ms: scenario === "pending" ? delay + appearAfterMs : delay,
    remaining_ms: scenario === "pending" ? delay : null,
    reaction_ms: reaction === undefined ? null : Math.round(reaction * 10) / 10,
    reads,
    model_calls: result.model_calls,
    perception_polls: result.perception_polls,
    preemptions: result.preemptions,
    state: result.state,
    reason: result.reason,
    tools,
    attacks,
    repeated_turns: repeatedTurns,
    violations,
  };
}

const rows = [];
for (let trial = 1; trial <= trials; trial++)
  for (const scenario of cases) rows.push({ trial, ...(await run(scenario)) });
const failures = rows.filter((row) => row.violations.length).length;
console.log(
  JSON.stringify(
    { trials, simulated: true, external_requests: 0, failures, rows },
    null,
    2
  )
);
if (failures) process.exitCode = 1;
