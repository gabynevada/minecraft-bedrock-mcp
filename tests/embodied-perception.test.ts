import { expect, test } from "bun:test";
import { EmbodiedAgentController } from "../src/controller/embodied/controller.js";
import { RunPause } from "../src/controller/embodied/pause.js";
import { decideWhileWatching } from "../src/controller/embodied/perception.js";
import { emptyMemory } from "../src/controller/embodied/memory.js";
import type { Decision, DecisionProvider } from "../src/controller/jev.js";
import type {
  Command,
  Frame,
  PlayerTransport,
} from "../src/controller/embodied/transport.js";

function frame(): Frame {
  return {
    view: {
      name: "Scout",
      lifecycle: "alive",
      pitch: 0,
      on_ground: true,
      health: 20,
      hunger: 20,
      action: null,
      visible: [],
      blocks: [],
      crosshair: null,
      crosshair_entity: null,
      events: [],
      cursor: 0,
    },
    inventory: { selected_slot: 0, slots: [] },
  };
}

const husk = { type: "husk", distance: 1, in_reach: true };
const inspect = { choice: "inspect", confidence: 1 };

function fixture() {
  const seen = frame();
  const actions: Command[] = [];
  const client: PlayerTransport = {
    observe: async () => structuredClone(seen),
    act: async (command) => {
      actions.push(command);
      return "completed";
    },
  };
  return { client, seen, actions };
}

test("a pending choice is preempted without waiting for a provider that ignores cancellation", async () => {
  const { client, seen, actions } = fixture();
  const pending = Promise.withResolvers<Decision>();
  let request: AbortSignal | undefined;
  const controller = new EmbodiedAgentController(client, {
    choose: async (_, __, signal) => {
      request = signal;
      seen.view.crosshair_entity = husk;
      return pending.promise;
    },
  });
  const result = await controller.run({ max_actions: 1, max_model_calls: 1 });
  expect(request?.aborted).toBe(true);
  expect(result).toMatchObject({
    reason: "CONTROL_LIMIT",
    actions: 1,
    defense_actions: 1,
    perception_polls: 1,
    preemptions: 1,
    model_calls: 1,
    model_attempts: 1,
    model_calls_without_usage: 1,
    decisions: 0,
  });
  pending.resolve(inspect);
  await Bun.sleep(0);
  expect(actions).toEqual([{ tool: "attack", args: { if_mob: "husk" } }]);
});

test("preemption during provider admission charges the attempt only and cancels the queued request", async () => {
  const { client, seen, actions } = fixture();
  let cancelled = false;
  const provider: DecisionProvider = {
    reportsDispatch: true,
    choose: async (_, __, signal) => {
      seen.view.cursor = 1;
      seen.view.events = [
        { id: 1, kind: "damage", cause: "projectile", amount: 1 },
      ];
      return new Promise((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            cancelled = true;
            reject(new Error("CANCELLED"));
          },
          { once: true }
        );
      });
    },
  };
  const result = await new EmbodiedAgentController(client, provider).run({
    max_actions: 1,
    max_model_calls: 1,
  });
  expect(result).toMatchObject({
    model_attempts: 1,
    model_calls: 0,
    model_calls_without_usage: 0,
    preemptions: 1,
  });
  expect(cancelled).toBe(true);
  expect(actions.map((a) => a.tool)).toEqual(["look"]);
});

test("a fresh routine decision resumes after defense without replaying the abandoned skill", async () => {
  const { client, seen, actions } = fixture();
  const pending = Promise.withResolvers<Decision>();
  let memory = emptyMemory();
  const offers: string[][] = [];
  client.act = async (command) => {
    actions.push(command);
    if (command.tool === "attack") {
      seen.view.crosshair_entity = null;
      seen.view.hunger = 10;
      seen.inventory.slots = [{ slot: 0, type: "minecraft:bread", count: 1 }];
      pending.resolve(inspect);
    } else if (command.tool === "use") seen.view.hunger = 15;
    return "completed";
  };
  const result = await new EmbodiedAgentController(
    client,
    {
      choose: async (_, options) => {
        offers.push(Object.keys(options));
        if (offers.length === 1) {
          seen.view.crosshair_entity = husk;
          return pending.promise;
        }
        return { choice: "eat", confidence: 1 };
      },
    },
    {
      load: async () => memory,
      save: async (next) => {
        memory = structuredClone(next);
      },
    }
  ).run({ max_actions: 2, max_model_calls: 2 });
  expect(result).toMatchObject({
    preemptions: 1,
    model_calls: 2,
    decisions: 1,
    defense_actions: 1,
  });
  expect(offers[0]).not.toContain("eat");
  expect(offers[1]).toContain("eat");
  expect(actions.map((a) => a.tool)).toEqual(["attack", "use"]);
  expect(memory.episodes.map((e) => [e.skill, e.result])).toEqual([
    ["defend", "completed"],
    ["eat", "completed"],
  ]);
});

for (const outcome of ["request_plan", "timeout"]) {
  test(`an urgent poll drains and takes priority when ${outcome} arrives mid-read`, async () => {
    const { client, seen, actions } = fixture();
    const pending = Promise.withResolvers<Decision>();
    const timeline: string[] = [];
    client.observe = async () => {
      if (timeline.length === 1) {
        timeline.push("reading");
        if (outcome === "timeout") pending.reject(new Error("JEV_TIMEOUT"));
        else
          pending.resolve({
            choice: "request_plan",
            confidence: 1,
            inputTokens: 1631,
            model: "jev-1.14.0",
          });
        await Bun.sleep(5);
        seen.view.crosshair_entity = husk;
      }
      timeline.push("read");
      return structuredClone(seen);
    };
    client.act = async (command) => {
      timeline.push("acting");
      actions.push(command);
      return "completed";
    };
    const result = await new EmbodiedAgentController(client, {
      choose: async () => pending.promise,
    }).run({ max_actions: 1 });
    expect(result).toMatchObject({
      model_calls: 1,
      preemptions: 1,
      attack_attempts: 1,
      decisions: 0,
      input_tokens: outcome === "timeout" ? 0 : 1631,
      model_calls_without_usage: outcome === "timeout" ? 1 : 0,
      model: outcome === "timeout" ? undefined : "jev-1.14.0",
    });
    expect(timeline).toEqual(["read", "reading", "read", "acting", "read"]);
    expect(actions).toHaveLength(1);
  });
}

test("a calm read that finishes during decision handling supplies the recheck", async () => {
  const { client, seen, actions } = fixture();
  const pending = Promise.withResolvers<Decision>();
  let reads = 0;
  client.observe = async () => {
    if (++reads === 2) {
      pending.resolve(inspect);
      await Bun.sleep(5);
    }
    return structuredClone(seen);
  };
  const result = await new EmbodiedAgentController(client, {
    choose: async () => pending.promise,
  }).run({ max_actions: 1 });
  expect(result).toMatchObject({
    reused_observations: 1,
    perception_polls: 1,
    decisions: 1,
  });
  expect(actions.map((a) => a.tool)).toEqual(["look"]);
  expect(reads).toBe(3);
});

test("a poll that finished before the decision cannot authorize a stale action", async () => {
  const { client, seen, actions } = fixture();
  const pending = Promise.withResolvers<Decision>();
  let reads = 0;
  client.observe = async () => {
    if (++reads === 2)
      setTimeout(() => {
        seen.view.crosshair_entity = husk;
        pending.resolve(inspect);
      }, 5);
    return structuredClone(seen);
  };
  const result = await new EmbodiedAgentController(client, {
    choose: async () => pending.promise,
  }).run({ max_actions: 1 });
  expect(result).toMatchObject({
    reused_observations: 0,
    perception_polls: 1,
    stale: 1,
  });
  expect(actions.map((a) => a.tool)).toEqual(["attack"]);
});

test("a player crossing during recovery invalidates the next hit", async () => {
  const { client, seen, actions } = fixture();
  seen.view.crosshair_entity = husk;
  let reads = 0;
  client.observe = async () => {
    if (++reads === 3) seen.view.crosshair_entity = { ...husk, type: "player" };
    return structuredClone(seen);
  };
  const result = await new EmbodiedAgentController(client, {
    choose: async () => ({ choice: "request_plan", confidence: 1 }),
  }).run({ max_actions: 2 });
  expect(result).toMatchObject({
    attack_rechecks: 1,
    attack_attempts: 1,
    reason: "PLANNER_REQUESTED",
  });
  expect(actions.map((a) => a.tool)).toEqual(["attack"]);
});

test("a control deadline during recovery stops new attacks and clears the wait", async () => {
  const { client, seen, actions } = fixture();
  seen.view.crosshair_entity = husk;
  const result = await new EmbodiedAgentController(client, {
    choose: async () => inspect,
  }).run({ duration_ms: 100 });
  expect(result).toMatchObject({
    reason: "CONTROL_LIMIT",
    attack_attempts: 1,
    attack_failures: 0,
    model_calls: 0,
  });
  expect(actions).toHaveLength(1);
});

test("a failed receipt is counted separately from a completed attack", async () => {
  const { client, seen } = fixture();
  seen.view.crosshair_entity = husk;
  client.act = async () => "failed";
  const result = await new EmbodiedAgentController(client, {
    choose: async () => inspect,
  }).run({ max_actions: 1 });
  expect(result).toMatchObject({
    attack_attempts: 1,
    attack_failures: 1,
    attack_rechecks: 0,
  });
});

test("a post-hit reach check holds aim once and only the fresh view can authorize another attack", async () => {
  for (const next of ["closer", "stationary", "player", "disabled"]) {
    const { client, seen, actions } = fixture();
    let reads = 0;
    client.observe = async () => {
      reads++;
      const far =
        reads > 1 &&
        (reads === 2 || next === "stationary" || next === "disabled");
      seen.view.crosshair_entity = far
        ? { ...husk, distance: 3.2, in_reach: false }
        : reads > 2 && next === "player"
          ? { ...husk, type: "player" }
          : husk;
      seen.view.visible = far
        ? [{ type: "husk", distance: 3.7, yaw: -3.5, pitch: -5 }]
        : [];
      return structuredClone(seen);
    };
    const result = await new EmbodiedAgentController(client, {
      choose: async () => ({ choice: "request_plan", confidence: 1 }),
    }).run({ max_actions: 2, proactive_reposition: next !== "disabled" });
    expect(result.reach_rechecks).toBe(next === "disabled" ? 0 : 1);
    expect(actions.map((a) => a.tool)).toEqual(
      next === "player"
        ? ["attack"]
        : ["attack", next === "closer" ? "attack" : "look"]
    );
    if (next === "closer") expect(result.attack_rechecks).toBe(1);
    if (next === "stationary") expect(reads).toBe(4);
  }
});

test("known attack failures are classified without assuming any damage", async () => {
  for (const status of ["NO_TARGET", "ACTION_REJECTED", "failed"] as const) {
    const { client, seen } = fixture();
    seen.view.crosshair_entity = husk;
    client.act = async () => status;
    const result = await new EmbodiedAgentController(client, {
      choose: async () => inspect,
    }).run({ max_actions: 1 });
    expect(result).toMatchObject({
      attack_attempts: 1,
      attack_failures: 1,
      attack_no_target: Number(status === "NO_TARGET"),
      attack_rejected: Number(status === "ACTION_REJECTED"),
    });
  }
});

test("a poll rejects a character change and drops the abandoned answer", async () => {
  const { client, seen, actions } = fixture();
  const pending = Promise.withResolvers<Decision>();
  let request: AbortSignal | undefined;
  const result = await new EmbodiedAgentController(client, {
    choose: async (_, __, signal) => {
      request = signal;
      seen.view.name = "Other";
      return pending.promise;
    },
  }).run({});
  expect(result).toMatchObject({
    reason: "CHARACTER_CHANGED",
    perception_polls: 1,
  });
  expect(request?.aborted).toBe(true);
  pending.reject(new Error("JEV_TRANSPORT_ERROR"));
  await Bun.sleep(0);
  expect(actions).toHaveLength(0);
});

test("parent cancellation stops pending work even if the provider never resolves", async () => {
  const { client, actions } = fixture();
  const abort = new AbortController();
  const pending = Promise.withResolvers<Decision>();
  let request: AbortSignal | undefined;
  const result = await new EmbodiedAgentController(client, {
    choose: async (_, __, signal) => {
      request = signal;
      abort.abort();
      return pending.promise;
    },
  }).run({ duration_ms: 1000 }, abort.signal);
  expect(result).toMatchObject({ state: "cancelled", perception_polls: 0 });
  expect(request?.aborted).toBe(true);
  pending.resolve(inspect);
  expect(actions).toHaveLength(0);
});

test("disabling defense skips polling even for a slow routine decision", async () => {
  const { client, actions } = fixture();
  const result = await new EmbodiedAgentController(client, {
    choose: async () => {
      await Bun.sleep(200);
      return inspect;
    },
  }).run({ self_defense: false, max_actions: 1 });
  expect(result).toMatchObject({
    perception_polls: 0,
    preemptions: 0,
    decisions: 1,
  });
  expect(actions.map((a) => a.tool)).toEqual(["look"]);
});

test("a rising mob after knockback is rechecked before turning up", async () => {
  const { client, seen, actions } = fixture();
  let reads = 0;
  client.observe = async () => {
    reads++;
    seen.view.crosshair_entity = reads === 2 ? null : husk;
    seen.view.visible =
      reads === 2 ? [{ type: "husk", distance: 3.1, yaw: 3, pitch: -17 }] : [];
    return structuredClone(seen);
  };
  const result = await new EmbodiedAgentController(client, {
    choose: async () => inspect,
  }).run({ max_actions: 2 });
  expect(actions.map((a) => a.tool)).toEqual(["attack", "attack"]);
  expect(result.attack_rechecks).toBe(1);
  expect(reads).toBe(4);
});

test("a steep post-hit view gets a fresh threat check before any model handoff", async () => {
  for (const returns of [true, false]) {
    const { client, seen, actions } = fixture();
    seen.view.crosshair_entity = husk;
    seen.view.pitch = 58;
    seen.view.health = 8;
    client.act = async (command) => {
      actions.push(command);
      seen.view.crosshair_entity = null;
      if (command.tool === "look") {
        seen.view.pitch += command.args.pitch;
        if (returns)
          seen.view.visible = [
            { type: "husk", distance: 3.8, yaw: 18, pitch: -3 },
          ];
      }
      return "completed";
    };
    const result = await new EmbodiedAgentController(client, {
      choose: async () => ({ choice: "request_plan", confidence: 1 }),
    }).run({ max_actions: 3, proactive_reposition: true });
    expect(actions.slice(0, 2)).toEqual([
      { tool: "attack", args: { if_mob: "husk" } },
      { tool: "look", args: { yaw: 0, pitch: -43 } },
    ]);
    expect(result).toMatchObject({
      attack_attempts: 1,
      camera_recoveries: 1,
      threats_reacquired: Number(returns),
      model_calls: returns ? 0 : 1,
    });
    if (returns)
      expect(actions[2]).toEqual({
        tool: "look",
        args: { yaw: 18, pitch: -3 },
      });
    else expect(result.reason).toBe("PLANNER_REQUESTED");
  }
});

test("a completed camera turn without a new view cannot count a reacquisition", async () => {
  const { client, seen } = fixture();
  seen.view.pitch = 58;
  seen.view.crosshair_entity = husk;
  client.act = async (command) => {
    if (command.tool === "attack") seen.view.crosshair_entity = null;
    else
      client.observe = async () => {
        throw new Error("PLAYER_UNAVAILABLE");
      };
    return "completed";
  };
  const result = await new EmbodiedAgentController(client, {
    choose: async () => ({ choice: "request_plan", confidence: 1 }),
  }).run({ proactive_reposition: true });
  expect(result).toMatchObject({
    camera_recoveries: 1,
    threats_reacquired: 0,
    model_calls: 0,
    reason: "RESULT_UNKNOWN",
  });
});

test("a fixed camera choice uses the refreshed pitch for small drift only", async () => {
  for (const [choice, start, target] of [
    ["inspect", 16.247, 45],
    ["level_view", 58, 15],
  ] as const) {
    for (const drift of [-0.04, 1]) {
      const { client, seen, actions } = fixture();
      seen.view.pitch = start;
      const controller = new EmbodiedAgentController(client, {
        choose: async () => {
          seen.view.pitch += drift;
          return { choice, confidence: 1 };
        },
      });
      const result = await controller.run({
        max_actions: 1,
        proactive_reposition: true,
      });
      if (drift === 1) {
        expect(actions).toEqual([]);
        expect(result.reason).toBe("SCENE_CHANGED");
      } else {
        expect(actions).toEqual([
          { tool: "look", args: { yaw: 0, pitch: target - (start + drift) } },
        ]);
        expect(result).toMatchObject({ model_calls: 1, stale: 0 });
      }
    }
  }
});

test("pause aborts pending model work and resume needs a fresh view within the original budget", async () => {
  const { client, actions, seen } = fixture();
  const pause = new RunPause();
  const started = Promise.withResolvers<AbortSignal>();
  const decision = Promise.withResolvers<Decision>();
  const controller = new EmbodiedAgentController(client, {
    choose: async (_, __, signal) => {
      started.resolve(signal);
      return decision.promise;
    },
  });
  const result = controller.run(
    { max_model_calls: 1, max_actions: 2 },
    undefined,
    pause
  );
  const request = await started.promise;
  await pause.pause();
  expect(request.aborted).toBe(true);
  expect(controller.progress).toEqual({
    actions: 0,
    model_calls: 1,
    vision_attempts: 0,
    vision_requests: 0,
    vision_disabled: false,
    follow_continuations: 0,
    blocked_moves: 0,
    health: 20,
    lifecycle: "alive",
    observed_at: expect.any(Number),
  });
  decision.resolve(inspect);
  await Bun.sleep(0);
  expect(actions).toEqual([]);
  seen.view.crosshair_entity = husk;
  client.act = async (command) => {
    actions.push(command);
    seen.view.crosshair_entity = null;
    return "completed";
  };
  pause.resume();
  expect(await result).toMatchObject({
    reason: "MODEL_CALL_LIMIT",
    actions: 1,
    decisions: 0,
    model_calls: 1,
  });
  expect(controller.progress).toBeUndefined();
  expect(actions).toEqual([{ tool: "attack", args: { if_mob: "husk" } }]);
});

test("pause drains a dispatched receipt and its journal, then continues a sweep", async () => {
  const { client, actions } = fixture();
  const pause = new RunPause();
  let memory = emptyMemory();
  const dispatched = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<"completed">();
  client.act = async (command) => {
    actions.push(command);
    dispatched.resolve();
    return receipt.promise;
  };
  const result = new EmbodiedAgentController(
    client,
    { choose: async () => ({ choice: "sweep_left", confidence: 1 }) },
    {
      load: async () => memory,
      save: async (m) => {
        memory = structuredClone(m);
      },
    }
  ).run(
    { proactive_reposition: true, max_actions: 3, max_model_calls: 1 },
    undefined,
    pause
  );
  await dispatched.promise;
  let acknowledged = false;
  const parked = pause.pause().then(() => {
    acknowledged = true;
  });
  await Bun.sleep(0);
  expect(acknowledged).toBe(false);
  expect(memory.episodes[0]?.result).toBe("unknown");
  receipt.resolve("completed");
  await parked;
  expect(memory.episodes[0]?.result).toBe("completed");
  expect(actions).toHaveLength(1);
  pause.resume();
  expect(await result).toMatchObject({
    reason: "CONTROL_LIMIT",
    model_calls: 1,
    actions: 3,
    sweeps: 1,
    rear_checks: 1,
    flank_checks: 1,
  });
});

test("pause during journal preparation rolls back the pending entry before acknowledgement", async () => {
  const { client, actions } = fixture();
  const pause = new RunPause();
  let memory = emptyMemory();
  const preparing = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const result = new EmbodiedAgentController(
    client,
    { choose: async () => inspect },
    {
      load: async () => memory,
      save: async (m) => {
        memory = structuredClone(m);
        preparing.resolve();
        await written.promise;
      },
    }
  ).run({ max_model_calls: 1 }, undefined, pause);
  await preparing.promise;
  const parked = pause.pause();
  written.resolve();
  await parked;
  expect(memory.episodes).toEqual([]);
  pause.resume();
  expect((await result).reason).toBe("MODEL_CALL_LIMIT");
  expect(actions).toEqual([]);
});

test("stop and the wall-clock deadline unblock a paused run", async () => {
  for (const cancel of [true, false]) {
    const { client } = fixture();
    const pause = new RunPause();
    const stop = new AbortController();
    const parked = pause.pause();
    const result = new EmbodiedAgentController(client, {
      choose: async () => inspect,
    }).run({ duration_ms: cancel ? 5000 : 100 }, stop.signal, pause);
    await parked;
    if (cancel) stop.abort();
    expect(await result).toMatchObject({
      reason: cancel ? "CANCELLED" : "CONTROL_LIMIT",
      actions: 0,
      model_calls: 0,
    });
    await pause.pause();
  }
});

test("an uncertain receipt ends the run even when a pause is pending", async () => {
  const { client } = fixture();
  const pause = new RunPause();
  const dispatched = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<"completed">();
  client.act = async () => {
    dispatched.resolve();
    return receipt.promise;
  };
  const controller = new EmbodiedAgentController(client, {
    choose: async () => inspect,
  });
  const result = controller.run({}, undefined, pause);
  await dispatched.promise;
  const parked = pause.pause();
  receipt.reject(new Error("RESULT_UNKNOWN"));
  await parked;
  expect(controller.progress).toBeUndefined();
  expect(await result).toMatchObject({
    state: "needs_plan",
    reason: "RESULT_UNKNOWN",
    actions: 1,
  });
});

test("an urgent sighting cancels a pending picture before any model call", async () => {
  const { client, seen, actions } = fixture();
  let capture: AbortSignal | undefined;
  client.glance = async (signal) => {
    capture = signal;
    seen.view.crosshair_entity = husk;
    return new Promise(() => {});
  };
  const result = await new EmbodiedAgentController(client, {
    choose: async () => inspect,
  }).run({ vision: "auto", max_actions: 1 });
  expect(capture?.aborted).toBe(true);
  expect(result).toMatchObject({
    vision_attempts: 1,
    vision_requests: 0,
    preemptions: 1,
    model_calls: 0,
  });
  expect(actions[0]?.tool).toBe("attack");
});

test("a stop or the time limit during the look after an action keeps the action confirmed", async () => {
  for (const [tool, cancel] of [
    ["look", true],
    ["look", false],
    ["use", true],
  ] as const) {
    const { client, seen, actions } = fixture();
    if (tool === "use") {
      seen.view.hunger = 10;
      seen.inventory.slots = [{ slot: 0, type: "minecraft:bread", count: 1 }];
    }
    const stop = new AbortController();
    const observe = client.observe;
    client.observe = async (signal) => {
      if (!actions.length) return observe(signal);
      if (cancel) setTimeout(() => stop.abort(), 5);
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    };
    let memory = emptyMemory();
    const result = await new EmbodiedAgentController(
      client,
      {
        choose: async () => ({
          choice: tool === "use" ? "eat" : "inspect",
          confidence: 1,
        }),
      },
      {
        load: async () => memory,
        save: async (m) => {
          memory = structuredClone(m);
        },
      }
    ).run(
      { self_defense: false, duration_ms: cancel ? 5000 : 200 },
      stop.signal
    );
    expect(actions.map((a) => a.tool)).toEqual([tool]);
    // Eating has to be seen to have worked, and a look has not.
    expect([result.reason, memory.episodes[0]?.result]).toEqual(
      tool === "use"
        ? ["RESULT_UNKNOWN", "unknown"]
        : [cancel ? "CANCELLED" : "CONTROL_LIMIT", "completed"]
    );
  }
});

test("a deadline that passes during a safety look makes the decision stale", async () => {
  const cancelled = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("CANCELLED")), {
        once: true,
      });
    });
  const slowLook = async () => {
    await Bun.sleep(60);
    return {
      observation: { frame: frame(), deadline: Infinity },
      urgent: false,
    };
  };
  const stop = new AbortController();
  const watch = () =>
    decideWhileWatching(stop.signal, Date.now() + 40, cancelled, slowLook, 10);
  await expect(watch()).rejects.toThrow("JEV_STALE");
  setTimeout(() => stop.abort(), 20);
  await expect(watch()).rejects.toThrow("CANCELLED");
});

test("a second pause holds even if the run has not yet stopped for the first", async () => {
  const pause = new RunPause();
  const first = pause.pause();
  pause.resume();
  const second = pause.pause();
  let left = false;
  const waiting = pause.wait(new AbortController().signal).then(() => {
    left = true;
  });
  await Promise.all([first, second]);
  await Bun.sleep(5);
  expect(left).toBe(false);
  pause.resume();
  await waiting;
  expect(pause.requested).toBe(false);
});
