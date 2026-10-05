import { expect, spyOn, test } from "bun:test";
import type {
  AgentObservation,
  ObservationProfile,
} from "../src/agent/protocol.js";
import { quietEscortObservation } from "../src/controller/observation-policy.js";
import { ProtectController } from "../src/controller/protect-controller.js";
import { protectGoalSchema } from "../src/controller/protect-policy.js";

function view(): AgentObservation {
  return {
    generation: "g",
    tick: 100,
    captured_at: Date.now(),
    self: {
      identity: "a",
      agent_id: "a",
      generation: "g",
      lifecycle: "alive",
      player_name: "A",
      display_name: "A",
      entity_id: "a",
      health: 20,
      position: { x: 0, y: 0, z: 0 },
      action: null,
      navigation: {
        state: "holding",
        registration: "r",
        expires_tick: 180,
        replans: 0,
        failed_plans: 0,
        stalled_ticks: 0,
        useful_distance: 0,
        recovery_attempts: 0,
        teleports: 0,
      },
    },
    camera: {
      eye: { x: 0, y: 1.6, z: 0 },
      yaw: 0,
      pitch: 0,
      fov: 80,
      maxDistance: 16,
    },
    blocks: [],
    visible: [
      {
        entity_id: "ward",
        type: "player",
        position: { x: 0, y: 0, z: 3 },
        distance: 3,
        bearing: 0,
      },
    ],
    inventory: { selected_slot: 0, slots: [] },
    movement: { forward: true, backward: true, left: true, right: true },
    protection: {
      registration: "r",
      player_entity_id: "ward",
      player_name: "Ward",
      events: [],
      observed_damage: 0,
      observed_self_damage: 0,
      incomplete: false,
      incoming: { tick: 100, complete: false, threats: [] },
      tracking: {
        state: "tracking",
        last_seen_tick: 100,
        last_seen_position: { x: 0, y: 0, z: 3 },
        reacquisitions: 0,
      },
    },
    sampling: {
      rays: 0,
      entity_limit: 0,
      complete: false,
      profile: "escort",
      omitted: ["blocks", "visible", "inventory", "movement"],
    },
  };
}

test("cheap escort renewal fails closed on danger, missing health and changed navigation", () => {
  expect(quietEscortObservation(view(), "r")).toBe(true);
  const unsafe: Array<(v: AgentObservation) => void> = [
    (v) => {
      delete v.self.health;
    },
    (v) => {
      v.self.health = 10;
    },
    (v) => {
      v.self.navigation!.expires_tick = v.tick;
    },
    (v) => {
      v.self.navigation!.state = "blocked";
    },
    (v) => {
      v.self.navigation!.registration = "other";
    },
    (v) => {
      v.protection!.tracking!.state = "searching";
    },
    (v) => {
      v.protection!.reason = "TARGET_DEAD";
    },
    (v) => {
      v.protection!.incomplete = true;
    },
    (v) => {
      delete v.protection!.incoming;
    },
    (v) => {
      v.protection!.incoming!.tick = v.tick - 1;
    },
    (v) => {
      v.protection!.events.push({
        event_id: "hit",
        tick: v.tick,
        expires_at: Date.now() + 10000,
        victim_id: "ward",
        damage: 1,
        cause: "entityAttack",
      });
    },
  ];
  for (const mutate of unsafe) {
    const v = view();
    mutate(v);
    expect(quietEscortObservation(v, "r")).toBe(false);
  }
});

test("quiet protection uses a cheap frame then refreshes combat state when an event reveals danger", async () => {
  const abort = new AbortController();
  const profiles: (ObservationProfile | undefined)[] = [];
  let wakes = 0;
  const v = view();
  const result = await new ProtectController({
    observe: async (_signal, profile) => {
      profiles.push(profile);
      const next = structuredClone(v);
      next.sampling.profile = profile ?? "full";
      if (profile === "escort") {
        next.visible = [];
        next.movement = { forward: false, backward: false };
        if (wakes >= 2) next.self.health = 5;
      }
      if (profiles.length === 4) abort.abort();
      return next;
    },
    waitForChange: async (ms) => {
      expect(ms).toBeLessThanOrEqual(1000);
      wakes++;
    },
    act: async () => {
      throw new Error("No renewal due and no tactical permission");
    },
  }).run(
    protectGoalSchema.parse({
      type: "protect",
      player_entity_id: "ward",
      calm_check_ms: 0,
    }),
    v.protection!,
    {
      signal: abort.signal,
      maxActions: 5,
      expiresAt: Date.now() + 10000,
      generation: "g",
      progress: { phase: "starting", observed_damage: 0, questions: 0 },
      evaluate: async () => {
        throw new Error("A cheap frame must never reach Jev");
      },
      onProgress: () => {},
    }
  );
  expect(result.state).toBe("cancelled");
  expect(profiles).toEqual(["combat", "escort", "escort", "combat"]);
});

test("quiet reacquisition resets the lost-contact deadline before a later loss", async () => {
  let now = 1000000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const abort = new AbortController();
  const v = view();
  let waits = 0;
  const profiles: (ObservationProfile | undefined)[] = [];
  try {
    const result = await new ProtectController({
      observe: async (_signal, profile) => {
        profiles.push(profile);
        const next = structuredClone(v);
        next.sampling.profile = profile ?? "full";
        // Initially lost; reacquire in a cheap frame after 600ms, then lose
        // sight again. Each loss gets its own full 1000ms search window.
        if (waits !== 1) {
          next.visible = [];
          next.protection!.reason = "TARGET_NOT_VISIBLE";
          next.protection!.tracking!.state = "searching";
        }
        return next;
      },
      waitForChange: async () => {
        waits++;
        now += 600;
      },
      act: async () => {
        throw new Error("Existing escort needs no renewal");
      },
    }).run(
      protectGoalSchema.parse({
        type: "protect",
        player_entity_id: "ward",
        calm_check_ms: 0,
        lost_contact_timeout_ms: 1000,
      }),
      v.protection!,
      {
        signal: abort.signal,
        maxActions: 5,
        expiresAt: now + 10000,
        generation: "g",
        progress: { phase: "starting", observed_damage: 0, questions: 0 },
        evaluate: async () => {
          throw new Error("Search and quiet reacquisition need no model");
        },
        onProgress: () => {},
      }
    );
    expect(result.state).toBe("needs_plan");
    expect(result.reason).toBe("TARGET_LOST");
    expect(waits).toBe(4);
    expect(now).toBe(1002400);
    // Wall time drives the fake lost-contact deadlines; reported durations use
    // the independent monotonic clock and must not inherit wall-clock jumps.
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(profiles.slice(0, 4)).toEqual([
      "combat",
      "escort",
      "escort",
      "combat",
    ]);
  } finally {
    clock.mockRestore();
  }
});
