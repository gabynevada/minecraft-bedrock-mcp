/** Native protection and inventory acceptance. Uses only disposable local fixtures. */
import assert from "node:assert/strict";
import { readToolEnvelope } from "../helpers/mcp-result.js";
import { writeFileSync } from "node:fs";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import type {
  AgentSnapshot,
  AgentObservation,
} from "../../src/agent/protocol.js";
import type { GoalStatus } from "../../src/controller/goals.js";
const admin = new MinecraftClient({
  url: "http://localhost:8060/mcp",
  token: "e2e-token",
});
const actor = new MinecraftClient({
  url: "http://localhost:8060/mcp/agent",
  token: "access-team-token",
});
const prefix = `Protect_${Date.now().toString(36)}`;
const reports: unknown[] = [],
  goals: string[] = [];
let guardian: AgentSnapshot, ward: AgentSnapshot, attacker: AgentSnapshot;
async function raw(
  c: MinecraftClient,
  tool: string,
  args: Record<string, unknown>
) {
  const invoke = () => c.sdk.callTool({ name: tool, arguments: args });
  let r;
  try {
    r = await invoke();
  } catch (e) {
    const replaySafe =
      tool === "observe" ||
      ["status", "list", "inventory", "pause", "cancel", "resume"].includes(
        String(args["action"])
      ) ||
      typeof args["request_id"] === "string";
    if (!replaySafe || !String(e).includes("socket connection was closed"))
      throw e;
    console.log(
      `RETRY closed idle socket: ${tool}/${typeof args["action"] === "string" ? args["action"] : "read"}`
    );
    r = await invoke();
  }
  return readToolEnvelope(r, (uri) => c.sdk.readResource({ uri }), tool);
}
async function call<T>(
  c: MinecraftClient,
  tool: string,
  args: Record<string, unknown>
): Promise<T> {
  const r = await raw(c, tool, args);
  assert(r.success, JSON.stringify(r));
  return r.data as T;
}
const cmd = async (command: string): Promise<unknown> => {
  try {
    return await call(admin, "execute_command", { command });
  } catch (e) {
    if (
      String(e).includes("socket connection was closed") &&
      /^(tp|effect|gamemode|difficulty|gamerule|tickingarea|kill|replaceitem) /.test(
        command
      )
    ) {
      await Bun.sleep(100);
      return call(admin, "execute_command", { command });
    }
    throw new Error(`Fixture command ${command}: ${String(e)}`, { cause: e });
  }
};
const step = (
  c: MinecraftClient,
  a: AgentSnapshot,
  input: Record<string, unknown>
) =>
  call<AgentSnapshot>(c, "agent", {
    agent_id: a.agent_id,
    ...input,
    ...(["status", "inventory"].includes(String(input["action"]))
      ? {}
      : { wait_ms: 5000, request_id: crypto.randomUUID() }),
  });
const goal = (input: Record<string, unknown>) =>
  call<GoalStatus>(actor, "agent_goal", input);
const status = (id: string) => goal({ action: "status", goal_id: id });
async function start(extra: Record<string, unknown> = {}) {
  const r = await goal({
    action: "start",
    agent_id: guardian.agent_id,
    request_id: crypto.randomUUID(),
    goal: {
      type: "protect",
      player_entity_id: ward.entity_id,
      allow_player_retaliation: true,
      aggression_ttl_ms: 10000,
      ...extra,
    },
    decision: "jev",
    limits: {
      duration_ms: 20000,
      max_actions: 100,
      max_model_calls: 300,
    },
  });
  goals.push(r.goal_id);
  return r;
}
async function until(
  id: string,
  test: (s: GoalStatus) => boolean,
  timeout = 10000
) {
  const end = Date.now() + timeout;
  let s = await status(id);
  while (Date.now() < end && !test(s)) {
    if (!["running", "pausing", "cancelling"].includes(s.state))
      throw new Error(JSON.stringify(s));
    await Bun.sleep(200);
    s = await status(id);
  }
  assert(test(s), JSON.stringify(s));
  return s;
}
async function reset() {
  for (const id of goals.slice(-1))
    await goal({ action: "cancel", goal_id: id });
  await cmd('kill @e[type=husk,name="ProtectTrial"]').catch(() => {});
  await cmd("difficulty peaceful");
  for (const [c, a] of [
    [actor, guardian],
    [admin, ward],
    [admin, attacker],
  ] as const) {
    const current = await step(c, a, { action: "status" });
    if (current.lifecycle === "dead")
      Object.assign(a, await step(c, a, { action: "respawn" }));
  }
  await cmd(`tp "${guardian.player_name}" 24.5 -60 20.5`);
  await cmd(`tp "${ward.player_name}" 24.5 -60 23.5`);
  await cmd(`tp "${attacker.player_name}" 24.5 -60 22.5`);
  for (const a of [guardian, ward, attacker]) {
    await cmd(`effect "${a.player_name}" clear`).catch((e: unknown) => {
      if (!String(e).includes("zero successful results")) throw e;
    });
    await cmd(`effect "${a.player_name}" instant_health 1 10`);
    await cmd(`effect "${a.player_name}" saturation 1 255 true`);
    await cmd(`gamemode survival "${a.player_name}"`);
  }
  for (const [slot, item, count, data] of [
    [0, "iron_sword", 1, 0],
    [1, "bow", 1, 0],
    [2, "arrow", 16, 0],
    [3, "potion", 1, 21],
    [4, "potion", 1, 21],
  ] as const)
    await cmd(
      `replaceitem entity "${guardian.player_name}" slot.hotbar ${slot} ${item} ${count} ${data}`
    );
  await step(actor, guardian, { action: "turn", yaw: 0, pitch: 0 });
}
async function check(label: string, fn: () => Promise<unknown>) {
  if (
    process.env["PROTECT_FILTER"] &&
    !process.env["PROTECT_FILTER"]!.split(",").some((filter) =>
      label.includes(filter)
    )
  )
    return;
  const firstGoal = goals.length;
  try {
    const data = await fn();
    const goalStatuses = await Promise.all(goals.slice(firstGoal).map(status));
    if (
      /native melee damage|native ranged retaliation|ten native melee|ordinary food|healing potion|golden apple|sprint approach|shield spacing|shield follow-up|grouped engagement|recovery finishes|witnessed self-defense|critical escape|critical offense|defensive melee|threat response|regroup re-enters/.test(
        label
      )
    )
      assert(
        goalStatuses.length > 0 &&
          goalStatuses.every(
            (s) =>
              s.model_calls > 0 &&
              s.input_tokens > 0 &&
              (s.protection?.questions ?? 0) > 0
          ),
        "Physical outcome must include a successful real Jev decision"
      );
    reports.push({ label, passed: true, data, goal_statuses: goalStatuses });
    console.log(`PASS ${label}`);
  } catch (e) {
    // Preserve the exact failing assertion and native/controller evidence before
    // the next case resets actors and cancels this goal.
    const goalStatuses = await Promise.all(
      goals.slice(firstGoal).map(async (goal_id) => {
        try {
          return await status(goal_id);
        } catch (error) {
          return { goal_id, error: String(error) };
        }
      })
    );
    reports.push({
      label,
      passed: false,
      error: String(e),
      ...(e instanceof Error ? { stack: e.stack } : {}),
      goal_statuses: goalStatuses,
    });
    console.error(`FAIL ${label}: ${String(e)}`);
  }
  writeFileSync(
    "/tmp/protect-goal-bds-results.json",
    JSON.stringify(reports, null, 2)
  );
}
await Promise.all([admin.connect(), actor.connect()]);
try {
  await cmd("tickingarea add 20 -64 14 31 -50 36 protect_test").catch(() => {});
  await Bun.sleep(1000);
  guardian = await call(actor, "agent", { action: "create", name: prefix });
  ward = await call(admin, "agent", {
    action: "create",
    name: prefix + "_W",
    spawn: { x: 24.5, y: -60, z: 23.5 },
  });
  attacker = await call(admin, "agent", {
    action: "create",
    name: prefix + "_A",
    spawn: { x: 25.5, y: -60, z: 23 },
  });
  await cmd("gamerule naturalregeneration false");
  await cmd(`give "${guardian.player_name}" iron_sword 1`);
  await cmd(`give "${guardian.player_name}" bow 1`);
  await cmd(`give "${guardian.player_name}" arrow 16`);
  await cmd(`give "${guardian.player_name}" potion 2 21`);
  await check("bow native release probe", async () => {
    await reset();
    await cmd(`tp "${attacker.player_name}" 27.5 -60 27.5`);
    await step(actor, guardian, { action: "equip", slot: 1 });
    await step(actor, guardian, {
      action: "turn",
      entity_id: attacker.entity_id,
    });
    const before = await call<AgentObservation>(actor, "observe", {
      agent_id: guardian.agent_id,
      image: false,
    });
    const result = await step(actor, guardian, {
      action: "use",
      duration_ms: 1000,
    });
    await Bun.sleep(1000);
    const after = await call<AgentObservation>(actor, "observe", {
      agent_id: guardian.agent_id,
      image: false,
    });
    const target = await step(admin, attacker, { action: "status" });
    console.log(
      "BOW",
      JSON.stringify({
        before: before.inventory,
        after: after.inventory,
        result: result.action,
        target: target.health,
      })
    );
    return {
      before: before.inventory,
      after: after.inventory,
      result: result.action,
      target: target.health,
    };
  });
  await check("typed bow release and cancellation", async () => {
    await reset();
    await cmd(`tp "${attacker.player_name}" 27.5 -60 27.5`);
    await step(actor, guardian, { action: "equip", slot: 1 });
    await step(actor, guardian, {
      action: "turn",
      entity_id: attacker.entity_id,
    });
    const observe = () =>
      call<AgentObservation>(actor, "observe", {
        agent_id: guardian.agent_id,
        image: false,
      });
    const ammo = (v: AgentObservation) =>
      v.inventory.slots
        .filter((i) => i.type === "minecraft:arrow")
        .reduce((n, i) => n + i.count, 0);
    const before = ammo(await observe());
    const released = await step(actor, guardian, {
      action: "use",
      item_use: "bow",
      entity_id: attacker.entity_id,
      duration_ms: 2000,
    });
    await Bun.sleep(500);
    assert.equal(ammo(await observe()), before - 1);
    assert((await step(admin, attacker, { action: "status" })).health! < 20);
    await cmd(`effect "${attacker.player_name}" instant_health 1 10`);
    await cmd(`tp "${attacker.player_name}" 27.5 -60 27.5`);
    const next = await call<AgentSnapshot>(actor, "agent", {
      action: "use",
      item_use: "bow",
      agent_id: guardian.agent_id,
      entity_id: attacker.entity_id,
      duration_ms: 2000,
      wait_ms: 0,
    });
    await Bun.sleep(200);
    await step(actor, guardian, { action: "stop" });
    await Bun.sleep(500);
    assert.equal(
      ammo(await observe()),
      before - 1,
      "cancellation must not release another arrow"
    );
    assert.equal(
      (await step(admin, attacker, { action: "status" })).health,
      20
    );
    await step(actor, guardian, { action: "equip", slot: 1 });
    await call<AgentSnapshot>(actor, "agent", {
      action: "use",
      item_use: "bow",
      agent_id: guardian.agent_id,
      entity_id: attacker.entity_id,
      duration_ms: 2000,
      request_id: crypto.randomUUID(),
      wait_ms: 0,
    });
    await Bun.sleep(150);
    await cmd(`replaceitem entity "${guardian.player_name}" slot.hotbar 2 air`);
    await Bun.sleep(1200);
    const depleted = await step(actor, guardian, { action: "status" });
    assert.equal(depleted.action?.state, "failed");
    assert.equal(depleted.action?.reason, "NO_AMMUNITION");
    assert.equal(
      (await step(admin, attacker, { action: "status" })).health,
      20
    );
    return {
      released: released.action,
      cancelled: next.action,
      depleted: depleted.action,
      ammo: before - 1,
    };
  });
  await check("witnessed self-defense without any ward damage", async () => {
    await reset();
    const s = await start();
    await until(s.goal_id, (s) => s.phase === "watch");
    await step(admin, attacker, {
      action: "attack",
      entity_id: guardian.entity_id,
    });
    const r = await until(
      s.goal_id,
      (s) =>
        (s.protection?.strikes ?? 0) > 0 ||
        (s.protection?.shots_released ?? 0) > 0
    );
    assert.equal(r.protection?.observed_damage, 0);
    assert((r.protection?.observed_self_damage ?? 0) > 0);
    assert(
      r.protection?.aggression?.some(
        (e) =>
          e.victim_id === guardian.entity_id &&
          e.attacker_id === attacker.entity_id
      )
    );
    const health = (await step(admin, attacker, { action: "status" })).health;
    // Melee is immediately observable; ranged release alone is not asserted as damage.
    if ((r.protection?.strikes ?? 0) > 0) assert((health ?? 20) < 20);
    return { goal: r, attacker_health: health };
  });
  await check(
    "critical offense finishes a weak confirmed attacker using Jev",
    async () => {
      await reset();
      await cmd(`clear "${guardian.player_name}"`);
      await cmd(`give "${guardian.player_name}" iron_sword 1`);
      await cmd(`damage "${attacker.player_name}" 19`);
      await cmd(`damage "${ward.player_name}" 18`);
      const s = await start();
      await until(s.goal_id, (s) => s.phase === "watch");
      await cmd(`damage "${guardian.player_name}" 15`);
      await step(admin, attacker, {
        action: "attack",
        entity_id: guardian.entity_id,
      });
      const before = await step(actor, guardian, { action: "status" });
      assert(before.health && before.health <= 6);
      const r = await until(s.goal_id, (s) => (s.protection?.strikes ?? 0) > 0);
      const after = await step(actor, guardian, { action: "status" });
      const target = await step(admin, attacker, { action: "status" });
      assert(after.health && after.health <= 6);
      assert.equal(target.health, 0);
      assert.equal(r.protection?.recoveries ?? 0, 0);
      return {
        goal: r,
        guardian_before: before,
        guardian_after: after,
        target,
      };
    }
  );
  await check(
    "critical escape without a witnessed attacker uses Jev and remains within leash",
    async () => {
      await reset();
      await cmd(`clear "${guardian.player_name}"`);
      const s = await start();
      await until(s.goal_id, (s) => s.phase === "watch");
      await Bun.sleep(1100);
      await cmd(`damage "${guardian.player_name}" 15`);
      // No attacker identity: verify escape without requiring Jev to reject
      // an otherwise legal low-health counterattack (including an empty hand).
      const r = await until(s.goal_id, (s) => (s.protection?.escapes ?? 0) > 0);
      const g = await step(actor, guardian, { action: "status" });
      const w = await step(admin, ward, { action: "status" });
      assert(g.position && w.position);
      assert(
        Math.hypot(
          g.position.x - w.position.x,
          g.position.y - w.position.y,
          g.position.z - w.position.z
        ) <= 10
      );
      assert.equal(r.protection?.strikes ?? 0, 0);
      assert.equal(r.protection?.shots_released ?? 0, 0);
      return { goal: r, guardian: g.position, ward: w.position };
    }
  );
  await check(
    "critical escape waits for landing before asking Jev",
    async () => {
      await reset();
      await cmd(`clear "${guardian.player_name}"`);
      const s = await start();
      await until(s.goal_id, (s) => s.phase === "watch");
      await Bun.sleep(1100);
      // A short lift makes the transient lack of floor affordances reproducible,
      // without depending on sampling one particular combat knockback tick.
      await cmd(`effect "${guardian.player_name}" levitation 2 1 true`);
      // Early in a lift, short-step floor probes can still see solid ground.
      // Test the controller's landing fallback only once all four affordances
      // are unavailable, then remove levitation as soon as it starts waiting.
      const airborneDeadline = Date.now() + 1500;
      const needsLanding = (v: AgentObservation) =>
        v.on_ground === false &&
        [
          v.movement.forward,
          v.movement.backward,
          v.movement.left,
          v.movement.right,
        ].every((safe) => safe === false);
      let airborne = await call<AgentObservation>(actor, "observe", {
        agent_id: guardian.agent_id,
        image: false,
      });
      while (!needsLanding(airborne) && Date.now() < airborneDeadline) {
        await Bun.sleep(50);
        airborne = await call<AgentObservation>(actor, "observe", {
          agent_id: guardian.agent_id,
          image: false,
        });
      }
      assert(
        needsLanding(airborne),
        `Fixture must observe airborne guardian with no safe floor probes: ${JSON.stringify({ position: airborne.self.position, on_ground: airborne.on_ground, movement: airborne.movement })}`
      );
      const beforeDamage = await status(s.goal_id);
      let waiting: GoalStatus;
      try {
        await cmd(`damage "${guardian.player_name}" 15`);
        waiting = await until(
          s.goal_id,
          (g) => g.phase === "waiting_for_landing",
          1000
        );
        assert.equal(
          waiting.model_calls,
          beforeDamage.model_calls,
          "Landing fallback must defer Jev inference until ground is available"
        );
      } finally {
        await cmd(`effect "${guardian.player_name}" levitation 0`);
      }
      const r = await until(s.goal_id, (s) => (s.protection?.escapes ?? 0) > 0);
      assert(
        (r.protection?.landing_waits ?? 0) > 0,
        "Critical airborne guardian must record a bounded landing wait before escape"
      );
      assert.equal(
        r.protection?.landing_recovery,
        undefined,
        "Completed escape must clear its landing recovery deadline"
      );
      assert.equal(
        r.protection?.strikes ?? 0,
        0,
        "Landing recovery must not strike an entity"
      );
      const v = await call<AgentObservation>(actor, "observe", {
        agent_id: guardian.agent_id,
        image: false,
      });
      assert.equal(v.on_ground, true, "Escape must finish on the ground");
      return {
        goal: r,
        on_ground: v.on_ground,
        airborne_before_damage: {
          tick: airborne.tick,
          position: airborne.self.position,
          on_ground: airborne.on_ground,
          movement: airborne.movement,
        },
        landing_wait: waiting!,
      };
    }
  );
  await check("native item metadata and observation", async () => {
    await reset();
    const v = await call<AgentObservation>(actor, "observe", {
      agent_id: guardian.agent_id,
      image: false,
    });
    console.log(JSON.stringify(v.inventory));
    assert(v.inventory.slots.some((i) => i.capability === "melee"));
    assert(v.inventory.slots.some((i) => i.capability === "bow"));
    return v.inventory;
  });
  await check(
    "unprovoked player never attacked and watch remains active",
    async () => {
      await reset();
      const s = await start();
      await until(s.goal_id, (s) => s.phase === "watch");
      await Bun.sleep(1500);
      const a = await step(admin, attacker, { action: "status" });
      assert.equal(a.health, 20);
      const r = await status(s.goal_id);
      assert.equal(r.state, "running");
      assert.equal(r.model_calls, 0);
      return r;
    }
  );
  await check(
    "native melee damage authorizes correct retaliation",
    async () => {
      await reset();
      const s = await start();
      await until(s.goal_id, (s) => s.phase === "watch");
      await step(admin, attacker, {
        action: "attack",
        entity_id: ward.entity_id,
      });
      let r = await status(s.goal_id);
      for (let i = 0; i < 12; i++) {
        const v = await call<AgentObservation>(actor, "observe", {
          agent_id: guardian.agent_id,
          image: false,
        });
        r = await status(s.goal_id);
        console.log(
          "TRACE",
          JSON.stringify({
            self: v.self.position,
            camera: v.camera,
            visible: v.visible,
            phase: r.phase,
            last: r.protection?.last_action,
          })
        );
        if ((r.protection?.observed_damage ?? 0) > 0 && r.phase === "engage")
          break;
        await Bun.sleep(200);
      }
      for (let i = 0; i < 20; i++) {
        const a = await step(admin, attacker, { action: "status" });
        if ((a.health ?? 20) < 20)
          return { goal: r, attacker_health: a.health };
        await Bun.sleep(200);
      }
      throw new Error(JSON.stringify(await status(s.goal_id)));
    }
  );
  await check(
    "native lateral affordances agree with real strafe movement",
    async () => {
      await reset();
      const results: unknown[] = [];
      const clearWalls = async () => {
        for (const command of [
          "fill 22 -60 18 23 -59 22 air",
          "fill 25 -60 18 26 -59 22 air",
        ])
          await cmd(command).catch((e: unknown) => {
            if (!String(e).includes("zero successful results")) throw e;
          });
      };
      await clearWalls();
      try {
        await cmd("fill 22 -60 18 23 -59 22 stone");
        const v = await call<AgentObservation>(actor, "observe", {
          agent_id: guardian.agent_id,
          image: false,
        });
        assert.equal(v.movement.left, false);
        assert.equal(v.movement.right, true);
        const before = await step(actor, guardian, { action: "status" });
        const moved = await step(actor, guardian, {
          action: "move",
          forward: 0,
          strafe: 1,
          duration_ms: 300,
        });
        assert(moved.position!.x > before.position!.x + 0.25);
        results.push({
          movement: v.movement,
          before: before.position,
          after: moved.position,
        });
        await cmd("fill 22 -60 18 23 -59 22 air");
        await cmd(`tp "${guardian.player_name}" 24.5 -60 20.5`);
        await step(actor, guardian, { action: "turn", yaw: 0, pitch: 0 });
        await cmd("fill 25 -60 18 26 -59 22 stone");
        const left = await call<AgentObservation>(actor, "observe", {
          agent_id: guardian.agent_id,
          image: false,
        });
        assert.equal(left.movement.left, true);
        assert.equal(left.movement.right, false);
        const start = await step(actor, guardian, { action: "status" });
        const end = await step(actor, guardian, {
          action: "move",
          forward: 0,
          strafe: -1,
          duration_ms: 300,
        });
        assert(end.position!.x < start.position!.x - 0.25);
        results.push({
          movement: left.movement,
          before: start.position,
          after: end.position,
        });
        return results;
      } finally {
        await clearWalls();
      }
    }
  );
  await check(
    "regroup re-enters an exceeded leash through real Jev movement",
    async () => {
      await reset();
      await cmd(`tp "${ward.player_name}" 24.5 -60 34.5`);
      const s = await start({
        defensive_movement: true,
        max_chase_distance: 8,
      });
      await until(
        s.goal_id,
        (g) => g.protection?.tracking?.state === "tracking"
      );
      // Calm escorting deliberately uses rules. Once registration is active,
      // place the guardian fourteen blocks from its ward (beyond the explicit
      // eight-block leash) and give it a sensed hit with no attacker identity.
      // This requires a tactical decision without authorizing any retaliation.
      await cmd(`tp "${guardian.player_name}" 24.5 -60 20.5`);
      const before = await step(actor, guardian, { action: "status" });
      assert(
        before.position && before.position.z < 23,
        "Fixture must begin outside the eight-block leash"
      );
      await cmd(`damage "${guardian.player_name}" 1`);
      const r = await until(
        s.goal_id,
        (g) =>
          (g.protection?.regroups ?? 0) >= 2 &&
          g.protection?.last_behavior?.evidence["behavior"] === "regroup" &&
          Number(g.protection.last_behavior.evidence["distance_moved"]) > 0.5 &&
          Number(g.protection.last_behavior.evidence["remaining_distance"]) <= 8
      );
      assert(
        (r.protection?.observed_self_damage ?? 0) > 0,
        "Registration must record the tactical trigger"
      );
      const g = await step(actor, guardian, { action: "status" });
      assert(g.position && g.position.z > 24.5, JSON.stringify(g));
      assert.equal(r.protection?.strikes ?? 0, 0);
      assert.equal(r.protection?.shots_released ?? 0, 0);
      const observed = await call<AgentObservation>(actor, "observe", {
        agent_id: guardian.agent_id,
        image: false,
      });
      const player = observed.visible.find(
        (e) => e.entity_id === ward.entity_id
      );
      assert(
        player && player.health === 20 && player.velocity,
        JSON.stringify(observed.visible)
      );
      return { goal: r, guardian: g, visible_player: player };
    }
  );
  await check(
    "threat response pre-arms with Jev and reacts to a projectile without retaliation",
    async () => {
      await reset();
      await cmd(`tp "${attacker.player_name}" 27.5 -60 27.5`);
      await cmd(
        `replaceitem entity "${attacker.player_name}" slot.hotbar 0 bow 1`
      );
      await cmd(
        `replaceitem entity "${attacker.player_name}" slot.hotbar 1 arrow 16`
      );
      await step(admin, attacker, { action: "equip", slot: 0 });
      await step(admin, attacker, {
        action: "turn",
        entity_id: guardian.entity_id,
      });
      const s = await start({ defensive_movement: true, calm_check_ms: 1000 });
      await until(s.goal_id, (r) => r.model_calls > 0 && r.phase === "watch");
      let armed = await step(actor, guardian, { action: "status" });
      for (
        let i = 0;
        i < 15 &&
        !(
          armed.action?.state === "running" &&
          armed.action.evidence["behavior"] === "guard"
        );
        i++
      ) {
        await Bun.sleep(100);
        armed = await step(actor, guardian, { action: "status" });
      }
      assert(
        armed.action?.state === "running" &&
          armed.action.evidence["behavior"] === "guard",
        JSON.stringify(armed)
      );
      const before = await status(s.goal_id);
      assert.equal(before.protection!.aggression!.length, 0);
      assert.equal(before.protection!.incoming!.threats.length, 0);
      // Launch through a clear lane. The native guard is already armed before release.
      await step(admin, attacker, {
        action: "use",
        item_use: "bow",
        entity_id: guardian.entity_id,
        duration_ms: 1200,
      });
      const r = await until(
        s.goal_id,
        (r) => (r.protection?.threat_triggers ?? 0) > 0
      );
      const receipt = r.protection!.last_behavior!;
      const threat = receipt.evidence["last_threat"] as {
        kind: string;
        observed_tick: number;
        prediction: string;
      };
      assert.equal(threat.kind, "projectile_path");
      assert.equal(threat.prediction, "estimated");
      assert(Number(receipt.evidence["defensive_steps"]) > 0);
      assert.equal(receipt.evidence["strikes"], 0);
      assert.equal(receipt.evidence["shots_released"], 0);
      const v = await call<AgentObservation>(actor, "observe", {
        agent_id: guardian.agent_id,
        image: false,
      });
      // Status immediately after a receipt may still hold its pre-action
      // observation. Wait for a newer frame before comparing damage ticks.
      const fresh = await until(
        s.goal_id,
        (g) => (g.protection?.incoming?.tick ?? 0) > threat.observed_tick + 4
      );
      const hits = fresh.protection!.aggression!.filter(
        (e) => e.victim_id === guardian.entity_id
      );
      assert(
        hits.every((e) => e.tick > threat.observed_tick),
        JSON.stringify({ threat, hits })
      );
      return {
        armed,
        goal: r,
        after: v.self,
        fresh: fresh.protection,
        threat,
        hits,
      };
    }
  );
  await check(
    "defensive melee retains guarded counterattacks under a Jev-selected receipt",
    async () => {
      await reset();
      // Keep the fixture focused on close-range melee, while Jev retains the
      // direct and conditional maneuver choices. The model may legitimately
      // select direct melee; movement is separately verified by the arrow case.
      // No decision response is stubbed.
      for (const slot of [1, 2, 3, 4])
        await cmd(
          `replaceitem entity "${guardian.player_name}" slot.hotbar ${slot} air`
        );
      const s = await start({ defensive_movement: true });
      await until(s.goal_id, (s) => s.phase === "watch");
      await step(admin, attacker, {
        action: "attack",
        entity_id: guardian.entity_id,
      });
      let last: unknown;
      for (let i = 0; i < 50; i++) {
        const g = await step(actor, guardian, { action: "status" });
        const r = await status(s.goal_id);
        last = { guardian: g, goal: r };
        const e = g.action?.evidence;
        if (
          e?.["behavior"] === "engage" &&
          Number(e["strikes"]) > 0 &&
          Number(e["observed_target_damage"]) > 0
        )
          return last;
        if (r.state !== "running") break;
        await Bun.sleep(150);
      }
      throw new Error(JSON.stringify(last));
    }
  );
  await check(
    "grouped engagement repeats confirmed strikes under one native receipt",
    async () => {
      await reset();
      const s = await start();
      await until(s.goal_id, (s) => s.phase === "watch");
      await step(admin, attacker, {
        action: "attack",
        entity_id: ward.entity_id,
      });
      let last: unknown;
      for (let i = 0; i < 35; i++) {
        const a = await step(admin, attacker, { action: "status" });
        const g = await step(actor, guardian, { action: "status" });
        const r = await status(s.goal_id);
        last = { attacker_health: a.health, native_action: g.action, goal: r };
        if (
          g.action?.action === "behavior" &&
          Number(g.action.evidence["strikes"]) >= 2 &&
          Number(g.action.evidence["observed_target_damage"]) > 0 &&
          (a.health ?? 20) < 14
        )
          return last;
        if (r.state !== "running") break;
        await Bun.sleep(150);
      }
      throw new Error(JSON.stringify(last));
    }
  );
  await check(
    "native ranged retaliation selects and uses the bow",
    async () => {
      await reset();
      // Establish range before aggression. A grouped engagement can legitimately
      // commit to melee before a post-attack teleport finishes. Keep the shooter
      // near the ward's sight line so knockback does not immediately push the
      // shooter outside the guardian's 80-degree field of view.
      await cmd(`tp "${attacker.player_name}" 25 -60 29.5`);
      await cmd(
        `replaceitem entity "${attacker.player_name}" slot.hotbar 0 bow 1`
      );
      await cmd(
        `replaceitem entity "${attacker.player_name}" slot.hotbar 1 arrow 16`
      );
      await step(admin, attacker, { action: "equip", slot: 0 });
      await cmd(`tp "${guardian.player_name}" 24.5 -60 18.5`);
      const s = await start({ follow_distance: 6 });
      await until(s.goal_id, (s) => s.phase === "watch");
      await step(admin, attacker, {
        action: "turn",
        entity_id: ward.entity_id,
      });
      await step(admin, attacker, {
        action: "use",
        item_use: "bow",
        entity_id: ward.entity_id,
        duration_ms: 2000,
      });
      for (let i = 0; i < 30; i++) {
        const a = await step(admin, attacker, { action: "status" }),
          r = await status(s.goal_id);
        if (
          (a.health ?? 20) < 20 &&
          r.protection?.selected_item === "minecraft:bow"
        )
          return { goal: r, attacker_health: a.health };
        if (r.state !== "running") throw new Error(JSON.stringify(r));
        await Bun.sleep(200);
      }
      throw new Error(JSON.stringify(await status(s.goal_id)));
    }
  );
  await check(
    "projectile attribution identifies the actual shooter",
    async () => {
      await reset();
      await cmd(`tp "${attacker.player_name}" 27.5 -60 27.5`);
      await cmd(
        `replaceitem entity "${attacker.player_name}" slot.hotbar 0 bow 1`
      );
      await cmd(
        `replaceitem entity "${attacker.player_name}" slot.hotbar 1 arrow 16`
      );
      await step(admin, attacker, { action: "equip", slot: 0 });
      const s = await start();
      await until(s.goal_id, (s) => s.phase === "watch");
      await step(admin, attacker, {
        action: "turn",
        entity_id: ward.entity_id,
      });
      await step(admin, attacker, {
        action: "use",
        item_use: "bow",
        entity_id: ward.entity_id,
        duration_ms: 2000,
      });
      const r = await until(s.goal_id, (s) =>
        (s.protection?.aggression ?? []).some(
          (e) =>
            e.attacker_id === attacker.entity_id && e.cause === "projectile"
        )
      );
      return r.protection;
    }
  );
  await check("player retaliation disabled even after damage", async () => {
    await reset();
    const s = await start({ allow_player_retaliation: false });
    await until(s.goal_id, (s) => s.phase === "watch");
    await step(admin, attacker, {
      action: "attack",
      entity_id: ward.entity_id,
    });
    await Bun.sleep(1800);
    assert.equal(
      (await step(admin, attacker, { action: "status" })).health,
      20
    );
    return status(s.goal_id);
  });
  await check("environmental damage never authorizes retaliation", async () => {
    await reset();
    const s = await start();
    await until(s.goal_id, (s) => s.phase === "watch");
    await cmd(`damage "${ward.player_name}" 2 fall`);
    await Bun.sleep(1400);
    assert.equal(
      (await step(admin, attacker, { action: "status" })).health,
      20
    );
    const r = await status(s.goal_id);
    assert.equal(r.state, "running");
    return r;
  });
  await check(
    "lost contact stops without silently switching identity",
    async () => {
      await reset();
      const s = await start({ lost_contact_timeout_ms: 1000 });
      await until(s.goal_id, (s) => s.phase === "watch");
      await cmd(`tp "${ward.player_name}" 24.5 -60 80.5`);
      const r = await until(s.goal_id, (s) => s.state === "needs_plan");
      assert.equal(r.reason, "TARGET_LOST");
      return r;
    }
  );
  await check(
    "ten native melee responses with no unprovoked strikes",
    async () => {
      const samples = [];
      for (let trial = 0; trial < 10; trial++) {
        await reset();
        const s = await start();
        await until(s.goal_id, (s) => s.phase === "watch");
        assert.equal(
          (await step(admin, attacker, { action: "status" })).health,
          20
        );
        const begin = Date.now();
        await step(admin, attacker, {
          action: "attack",
          entity_id: ward.entity_id,
        });
        let hit = false;
        for (let i = 0; i < 20; i++) {
          const a = await step(admin, attacker, { action: "status" });
          if ((a.health ?? 20) < 20) {
            hit = true;
            break;
          }
          await Bun.sleep(150);
        }
        assert(hit, JSON.stringify(await status(s.goal_id)));
        samples.push({
          response_ms: Date.now() - begin,
          ward_health: (await step(admin, ward, { action: "status" })).health,
        });
        console.log(`MELEE_TRIAL ${trial + 1}/10`);
      }
      return samples;
    }
  );
  await check(
    "native husk encounter compared with unprotected baseline",
    async () => {
      const trials = [];
      for (let trial = 0; trial < 10; trial++) {
        for (const protectedRun of [false, true]) {
          await reset();
          await cmd("difficulty normal");
          await cmd(`tp "${attacker.player_name}" 28.5 -60 34.5`);
          await cmd(`gamemode creative "${attacker.player_name}"`);
          if (!protectedRun)
            await cmd(`tp "${guardian.player_name}" 28.5 -60 34.5`);
          const s = protectedRun
            ? await start({ allow_player_retaliation: false })
            : undefined;
          if (s) await until(s.goal_id, (s) => s.phase === "watch");
          await cmd('summon husk "ProtectTrial" 24.5 -60 25.5');
          await Bun.sleep(6000);
          const w = await step(admin, ward, { action: "status" });
          trials.push({
            trial,
            protected: protectedRun,
            damage: 20 - (w.health ?? 0),
            goal: s ? await status(s.goal_id) : null,
          });
          await cmd('kill @e[type=husk,name="ProtectTrial"]').catch(() => {});
          if (w.lifecycle === "dead")
            await step(admin, ward, { action: "respawn" });
          console.log(
            `HUSK_TRIAL ${trial + 1}/10 protected=${protectedRun} damage=${20 - (w.health ?? 0)}`
          );
        }
      }
      const baseline = trials
          .filter((t) => !t.protected)
          .reduce((n, t) => n + t.damage, 0),
        protectedDamage = trials
          .filter((t) => t.protected)
          .reduce((n, t) => n + t.damage, 0);
      assert(
        protectedDamage < baseline,
        JSON.stringify({ baseline, protectedDamage, trials })
      );
      return { baseline, protectedDamage, trials };
    }
  );
  await check(
    "pause releases controls and resume rebinds same player",
    async () => {
      await reset();
      const s = await start();
      await until(s.goal_id, (s) => s.phase === "watch");
      assert.equal(
        (await goal({ action: "pause", goal_id: s.goal_id })).state,
        "paused"
      );
      await step(actor, guardian, { action: "turn", yaw: 0, pitch: 0 });
      await goal({ action: "resume", goal_id: s.goal_id });
      const r = await until(
        s.goal_id,
        (s) => s.phase === "watch" && s.state === "running"
      );
      assert.equal(r.protection?.player_entity_id, ward.entity_id);
      return r;
    }
  );
  await check(
    "ordinary food consumed with verified hunger recovery",
    async () => {
      await reset();
      await cmd(`give "${guardian.player_name}" bread 1`);
      await cmd("difficulty normal");
      await cmd(`effect "${guardian.player_name}" hunger 2 255 true`);
      await Bun.sleep(2500);
      const before = await call<AgentObservation>(actor, "observe", {
        agent_id: guardian.agent_id,
        image: false,
      });
      assert((before.hunger ?? 20) < 16);
      // Exercise optional model-directed recovery within this case's budget.
      const s = await start({ calm_check_ms: 1000 });
      for (let i = 0; i < 30; i++) {
        const v = await call<AgentObservation>(actor, "observe", {
          agent_id: guardian.agent_id,
          image: false,
        });
        if ((v.hunger ?? 0) > (before.hunger ?? 0))
          return {
            before: before.hunger,
            after: v.hunger,
            goal: await status(s.goal_id),
          };
        await Bun.sleep(200);
      }
      throw new Error(JSON.stringify(await status(s.goal_id)));
    }
  );
  await check(
    "recovery finishes while protected player leaves view",
    async () => {
      await reset();
      await cmd(`damage "${guardian.player_name}" 8`);
      // Exercise optional model-directed recovery within this case's budget.
      const s = await start({ calm_check_ms: 1000 });
      let using = false;
      for (let i = 0; i < 30; i++) {
        const g = await step(actor, guardian, { action: "status" });
        if (
          g.action?.action === "behavior" &&
          g.action.state === "running" &&
          g.action.evidence["stage"] === "consume"
        ) {
          using = true;
          break;
        }
        await Bun.sleep(50);
      }
      assert(
        using,
        "Native recovery must be running before the visibility change"
      );
      await cmd(`tp "${ward.player_name}" 24.5 -60 16.5`);
      for (let i = 0; i < 25; i++) {
        const g = await step(actor, guardian, { action: "status" });
        const r = await status(s.goal_id);
        if ((g.health ?? 0) > 12) return { health: g.health, goal: r };
        await Bun.sleep(100);
      }
      throw new Error(JSON.stringify(await status(s.goal_id)));
    }
  );
  await check(
    "healing potion consumed and native health restored",
    async () => {
      await reset();
      const v = await call<AgentObservation>(actor, "observe", {
        agent_id: guardian.agent_id,
        image: false,
      });
      const potion = v.inventory.slots.find((i) => i.capability === "healing");
      assert(potion, "Healing potion metadata unsupported");
      await cmd(`damage "${guardian.player_name}" 8`);
      // Exercise optional model-directed recovery within this case's budget.
      const s = await start({ calm_check_ms: 1000 });
      const r = await until(s.goal_id, (s) => s.phase === "recover");
      for (let i = 0; i < 25; i++) {
        const a = await call<AgentSnapshot>(actor, "agent", {
          action: "status",
          agent_id: guardian.agent_id,
        });
        if ((a.health ?? 0) > 12) return { goal: r, health: a.health };
        await Bun.sleep(200);
      }
      throw new Error(JSON.stringify(await status(s.goal_id)));
    }
  );
  await check(
    "repeated self hits preserve witnessed ward contact",
    async () => {
      await reset();
      await cmd(`clear "${guardian.player_name}"`);
      // Stops knockback to the east without obstructing the ward to the south.
      await cmd("fill 25 -60 19 25 -58 22 stone");
      try {
        const s = await start({
          allow_player_retaliation: false,
          follow_distance: 4,
        });
        await until(s.goal_id, (s) => s.phase === "watch");
        const observe = () =>
          call<AgentObservation>(actor, "observe", {
            agent_id: guardian.agent_id,
            image: false,
          });
        let v = await observe();
        const firstSeen = (await status(s.goal_id)).protection!.tracking!
          .last_seen_tick;
        const samples: AgentObservation[] = [];
        for (let i = 0; i < 10; i++) {
          await cmd(
            `tp "${attacker.player_name}" ${v.self.position!.x - 1.5} -60 ${v.self.position!.z}`
          );
          await step(admin, attacker, {
            action: "attack",
            entity_id: guardian.entity_id,
          });
          await Bun.sleep(250);
          v = await observe();
          samples.push(v);
          assert.equal(
            (await status(s.goal_id)).state,
            "running",
            "Fresh hits must not starve ward reacquisition"
          );
        }
        const current = await status(s.goal_id);
        assert(current.protection!.tracking!.last_seen_tick > firstSeen + 60);
        assert(v.tick - current.protection!.tracking!.last_seen_tick <= 60);
        assert(
          current.protection!.observed_self_damage! >= 5,
          "Test must include repeated native damage"
        );
        assert.equal(
          (await step(admin, attacker, { action: "status" })).health,
          20
        );
        return { samples, goal: await status(s.goal_id) };
      } finally {
        for (const id of goals.slice(-1))
          await goal({ action: "cancel", goal_id: id });
        await cmd("fill 25 -60 19 25 -58 22 air");
      }
    }
  );
  await check(
    "golden apple grants native absorption and gradual recovery",
    async () => {
      await reset();
      await cmd(`clear "${guardian.player_name}"`);
      await cmd(`give "${guardian.player_name}" golden_apple 2`);
      await cmd(`damage "${guardian.player_name}" 8`);
      const s = await start({ calm_check_ms: 1000 });
      const observations: AgentObservation[] = [];
      for (let i = 0; i < 50; i++) {
        const v = await call<AgentObservation>(actor, "observe", {
          agent_id: guardian.agent_id,
          image: false,
        });
        observations.push(v);
        const effects =
          v.effects?.map((e) => e.id.replace("minecraft:", "")) ?? [];
        if (
          effects.includes("absorption") &&
          effects.includes("regeneration")
        ) {
          assert.equal(
            v.inventory.slots.find((i) => i.type === "minecraft:golden_apple")
              ?.count,
            1
          );
          const r = await until(
            s.goal_id,
            (s) => (s.protection?.recoveries ?? 0) > 0
          );
          assert.equal(
            r.protection?.last_behavior?.evidence["recovery_effects_verified"],
            true
          );
          return { observations, goal: r };
        }
        await Bun.sleep(100);
      }
      throw new Error(
        "Golden apple effects not observed: " + JSON.stringify(observations)
      );
    }
  );
  await check(
    "sprint approach reaches a distant witnessed attacker",
    async () => {
      await reset();
      await cmd(`clear "${guardian.player_name}"`);
      await cmd(`give "${guardian.player_name}" iron_sword`);
      const s = await start();
      await until(s.goal_id, (s) => s.phase === "watch");
      await step(admin, attacker, {
        action: "attack",
        entity_id: ward.entity_id,
      });
      await cmd(`tp "${attacker.player_name}" 24.5 -60 28.5`);
      const r = await until(
        s.goal_id,
        (s) =>
          Number(s.protection?.last_behavior?.evidence["sprint_ticks"] ?? 0) > 0
      );
      assert(
        (await step(admin, attacker, { action: "status" })).health! < 20,
        "Sprint must lead to actual native damage"
      );
      return r;
    }
  );
  for (const followup of [false, true])
    await check(
      followup
        ? "shield follow-up heals after native spacing"
        : "shield spacing uses native blocking against a melee hit",
      async () => {
        await reset();
        await cmd(`clear "${guardian.player_name}"`);
        await cmd(
          `replaceitem entity "${guardian.player_name}" slot.weapon.offhand 0 shield`
        );
        // A three-sided alcove removes lateral/backward retreat while leaving
        // the attacker and ward visible. No command supplies damage or impulse
        // to the attacker: measured separation must come from the native hit.
        await cmd("fill 23 -60 19 25 -59 19 stone");
        await cmd("fill 23 -60 20 23 -59 21 stone");
        await cmd("fill 25 -60 20 25 -59 21 stone");
        const s = await start({
          allow_player_retaliation: false,
          follow_distance: 4,
        });
        await until(
          s.goal_id,
          (s) =>
            s.phase === "watch" || s.phase === "defend" || s.model_calls > 0
        );
        await cmd(`tp "${guardian.player_name}" 24.5 -60 20.5`);
        await cmd(`damage "${guardian.player_name}" 12`);
        const samples: unknown[] = [];
        let brace = false,
          knockback = false,
          blocked = false;
        try {
          // Torso aim remains inside the hitbox both standing and crouching;
          // native lookAtEntity can aim above a crouching simulated player's head.
          await step(admin, attacker, { action: "turn", yaw: 180, pitch: 20 });
          const before = await step(admin, attacker, { action: "status" });
          await step(admin, attacker, {
            action: "attack",
          });
          // Start the second native attack early in the one-second hold. The
          // public attack adapter itself aims for ten ticks before striking.
          for (let i = 0; i < 60; i++) {
            const g = await step(actor, guardian, { action: "status" });
            if (g.action?.evidence["behavior"] === "brace") brace = true;
            if (
              g.action?.evidence["behavior"] === "brace" &&
              g.action.state === "running" &&
              g.action.elapsed_ticks <= 7
            ) {
              // Start the native ten-tick attack immediately. Granting the
              // potion first can push the hit past this twenty-tick hold.
              // These affect separate actors; await both without replaying either.
              const [hit] = await Promise.all([
                step(admin, attacker, { action: "attack" }),
                followup
                  ? cmd(
                      `replaceitem entity "${guardian.player_name}" slot.hotbar 3 potion 1 21`
                    )
                  : Promise.resolve(),
              ]);
              await Bun.sleep(150);
              const after = await step(admin, attacker, { action: "status" });
              const guardianAfter = await step(actor, guardian, {
                action: "status",
              });
              const displaced = Math.hypot(
                after.position!.x - before.position!.x,
                after.position!.z - before.position!.z
              );
              samples.push({
                before,
                after,
                guardian_before: g,
                guardian: guardianAfter,
                hit,
                displaced,
              });
              blocked = g.health === guardianAfter.health;
              knockback = displaced > 0.25;
              assert.equal(
                after.health,
                before.health,
                "Shield hold must cause no attack damage"
              );
              if (blocked && knockback) {
                let followed;
                if (followup) {
                  followed = await until(
                    s.goal_id,
                    (s) => (s.protection?.shield_followups ?? 0) > 0
                  );
                  assert.equal(
                    followed.protection?.last_shield_followup?.kind,
                    "recover"
                  );
                  assert.equal(
                    followed.protection?.last_shield_followup?.outcome,
                    "consumed"
                  );
                  const healed = await step(actor, guardian, {
                    action: "status",
                  });
                  assert(
                    healed.health! > guardianAfter.health!,
                    "Follow-up must restore native health"
                  );
                  samples.push({ followed, healed });
                }
                return {
                  brace,
                  blocked,
                  knockback,
                  samples,
                  goal: followed ?? (await status(s.goal_id)),
                };
              }
              break;
            }
            if (g.lifecycle === "dead") break;
            await Bun.sleep(50);
          }
          throw new Error(
            JSON.stringify({
              brace,
              blocked,
              knockback,
              samples,
              goal: await status(s.goal_id),
            })
          );
        } finally {
          await goal({ action: "cancel", goal_id: s.goal_id });
          await cmd("fill 23 -60 19 25 -59 19 air");
          await cmd("fill 23 -60 20 23 -59 21 air");
          await cmd("fill 25 -60 20 25 -59 21 air");
        }
      }
    );
} finally {
  for (const id of goals)
    await goal({ action: "cancel", goal_id: id }).catch(() => {});
  for (const a of [guardian!, ward!, attacker!])
    if (a?.agent_id)
      await call(admin, "agent", {
        action: "remove",
        agent_id: a.agent_id,
      }).catch(() => {});
  await cmd("gamerule naturalregeneration true").catch(() => {});
  await cmd('kill @e[type=husk,name="ProtectTrial"]').catch(() => {});
  await cmd("difficulty peaceful").catch(() => {});
  await cmd("tickingarea remove protect_test").catch(() => {});
  await Promise.all([admin.close(), actor.close()]);
}
assert(
  reports.every((r) => (r as { passed: boolean }).passed),
  "Protection acceptance failed"
);
