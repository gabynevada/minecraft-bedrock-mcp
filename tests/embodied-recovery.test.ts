import { expect, test } from "bun:test";
import { EmbodiedAgentController } from "../src/controller/embodied/controller.js";
import { SelfDefense } from "../src/controller/embodied/defense.js";
import { clearStep } from "../src/controller/embodied/skills.js";
import type { Command, Frame } from "../src/controller/embodied/transport.js";

// Only the test fixture knows the simulated heading. The controller gets
// observations relative to the character and receipts for completed turns.
function encounter(
  type: "husk" | "creeper",
  ground: (yaw: number, steps: number) => boolean
) {
  let yaw = 0,
    pitch = 0,
    steps = 0,
    cursor = 0;
  const actions: Command[] = [];
  const moves: number[] = [];
  const scene = {
    actions,
    moves,
    threat: true,
    damage: false,
    rejectMove: false,
    rejectTurn: false,
    observe(): Frame {
      const visible = scene.threat && yaw === 0;
      if (scene.damage) cursor++;
      return {
        view: {
          name: "Pip",
          lifecycle: "alive",
          health: type === "husk" ? 5 : 20,
          pitch,
          on_ground: true,
          action: null,
          crosshair: null,
          crosshair_entity: null,
          visible: visible ? [{ type, yaw: 0, distance: 2.5 }] : [],
          blocks: [
            {
              step_height: 0,
              face: "Up",
              block: ground(yaw, steps)
                ? "minecraft:grass_block"
                : "minecraft:lava",
              distance: 2,
              yaw: 0,
              pitch: 0,
            },
          ],
          cursor,
          events: scene.damage
            ? [{ kind: "damage", id: cursor, amount: 1, cause: "entityAttack" }]
            : [],
        },
        inventory: { selected_slot: 0, slots: [] },
      };
    },
    async act(command: Command): Promise<"completed" | "failed"> {
      actions.push(command);
      if (command.tool === "look") {
        if (scene.rejectTurn && yaw === 180) return "failed";
        yaw = (yaw + command.args.yaw + 360) % 360;
        pitch += command.args.pitch;
      } else if (command.tool === "move") {
        moves.push(yaw);
        if (scene.rejectMove && yaw === 180) return "failed";
        steps++;
      }
      return "completed";
    },
  };
  const controller = new EmbodiedAgentController(
    {
      observe: async () => scene.observe(),
      act: (command) => scene.act(command),
    },
    { choose: async () => ({ choice: "request_plan", confidence: 1 }) }
  );
  return {
    scene,
    run: () => controller.run({ objective: "survive", max_actions: 20 }),
  };
}

for (const type of ["husk", "creeper"] as const) {
  test(`blocked ${type} retreat checks both diagonals and stops despite new damage`, async () => {
    const { scene, run } = encounter(type, () => false);
    scene.damage = true;
    const result = await run();
    expect(result).toMatchObject({
      state: "needs_plan",
      reason: "RETREAT_BLOCKED",
      actions: 4,
      defense_actions: 4,
      attack_attempts: 0,
      model_calls: 0,
    });
    expect(
      scene.actions.map((c) => (c.tool === "look" ? c.args.yaw : c.tool))
    ).toEqual([180, -60, 120, 120]);
  });
}

test("a newly unsafe floor triggers a fresh check on an alternate heading", async () => {
  const { scene } = encounter("creeper", (yaw, steps) =>
    steps === 0 ? yaw === 180 : yaw === 240
  );
  const defense = new SelfDefense();
  for (let i = 0; i < 6; i++) {
    const frame = scene.observe();
    defense.observe(frame);
    const response = defense.next(frame, clearStep(frame))!;
    expect(defense.next(frame, clearStep(frame))).toEqual(response);
    await scene.act(response.command);
    defense.completed(response.skill);
  }
  expect(scene.moves).toEqual([180, 240]);
  expect(scene.observe().view.visible).toHaveLength(1);
});

test("a threat gone after a blocked retreat clears the episode before a later encounter", async () => {
  const { scene } = encounter("husk", () => false);
  const defense = new SelfDefense();
  for (let i = 0; i < 4; i++) {
    const frame = scene.observe();
    defense.observe(frame);
    const response = defense.next(frame, clearStep(frame))!;
    await scene.act(response.command);
    defense.completed(response.skill);
  }
  scene.threat = false;
  const calm = scene.observe();
  defense.observe(calm);
  expect(defense.next(calm, clearStep(calm))).toBeUndefined();
  scene.threat = true;
  const fresh = scene.observe();
  defense.observe(fresh);
  expect(defense.next(fresh, clearStep(fresh))?.skill).toBe("turn_away");
});

test("completed movement without separation cannot keep restarting the escape", async () => {
  const { scene, run } = encounter("husk", () => true);
  const result = await run();
  expect(result).toMatchObject({
    state: "needs_plan",
    reason: "RETREAT_STALLED",
    actions: 8,
    model_calls: 0,
  });
  expect(scene.moves).toEqual([180, 180, 180, 180]);
});

test("known move failure disqualifies the current route even if its floor still looks clear", async () => {
  const { scene, run } = encounter("husk", () => true);
  scene.rejectMove = true;
  const result = await run();
  expect(result.reason).toBe("RETREAT_STALLED");
  expect(scene.moves).toEqual([180, 120, 120, 180, 120, 120]);
});

test("a failed turn never authorizes a step in an uncertain direction", async () => {
  const { scene, run } = encounter("creeper", (yaw) => yaw !== 180);
  scene.rejectTurn = true;
  expect((await run()).reason).toBe("RETREAT_BLOCKED");
  expect(scene.moves).toEqual([]);
});

test("a low-health counter requires a ready held sword and cannot repeat on success or failure", () => {
  const { scene } = encounter("husk", () => true);
  const f = scene.observe();
  f.view.crosshair_entity = { type: "husk", distance: 2, in_reach: true };
  f.inventory.slots = [{ type: "minecraft:iron_sword", slot: 0, count: 1 }];
  for (const outcome of ["failed", "completed"] as const) {
    const defense = new SelfDefense();
    defense.observe(f);
    expect(defense.next(f, true, false)?.skill).toBe("turn_away");
    expect(defense.next(f, true)?.command).toEqual({
      tool: "attack",
      args: { if_mob: "husk" },
    });
    defense[outcome]("counter");
    defense.observe(f);
    expect(defense.next(f, true)?.skill).toBe("turn_away");
  }
  const defense = new SelfDefense();
  f.inventory.selected_slot = 1;
  expect(defense.next(f, true)?.skill).toBe("turn_away");
  f.inventory.selected_slot = 0;
  f.view.visible.push({ type: "creeper", yaw: 10, distance: 3 });
  expect(defense.next(f, true)?.skill).toBe("turn_away");
});

test("push cues can redirect but cannot extend the sweep or authorize a blind attack", () => {
  const { scene } = encounter("husk", () => true);
  scene.threat = false;
  const defense = new SelfDefense();
  const f = scene.observe();
  defense.observe(f);
  for (let id = 1; id <= 5; id++) {
    f.view.cursor = id;
    f.view.events = [
      { kind: "damage", id, amount: 1, cause: "entityAttack", push_yaw: 45 },
    ];
    defense.observe(f);
    const response = defense.next(f, true);
    expect(response?.command).toEqual({
      tool: "look",
      args: { yaw: -135, pitch: 28 },
    });
    defense.completed(response!.skill);
  }
  defense.observe(f);
  expect(defense.next(f, true)).toBeUndefined();
});

test("a retreat splits visible flanks but a creeper takes precedence", () => {
  const { scene } = encounter("husk", () => true);
  const f = scene.observe();
  f.view.visible = [
    { type: "husk", yaw: -30, distance: 2 },
    { type: "husk", yaw: 20, distance: 4 },
  ];
  const defense = new SelfDefense();
  expect(defense.next(f, true)?.command).toEqual({
    tool: "look",
    args: { yaw: 175, pitch: 50 },
  });
  f.view.visible.push({ type: "creeper", yaw: 20, distance: 3 });
  expect(defense.next(f, true)?.command).toEqual({
    tool: "look",
    args: { yaw: -160, pitch: 50 },
  });
});

test("a new rear push can interrupt distant tracking but never a ready close defense", () => {
  const { scene } = encounter("husk", () => true);
  const f = scene.observe();
  f.view.health = 14;
  f.view.visible[0]!.distance = 3.6;
  const defense = new SelfDefense();
  defense.observe(f);
  f.view.events = [
    { kind: "damage", amount: 3, cause: "entityAttack", id: 1, push_yaw: 0 },
  ];
  f.view.cursor = 1;
  defense.observe(f);
  expect(defense.next(f, true)?.command).toEqual({
    tool: "look",
    args: { yaw: 180, pitch: 28 },
  });
  f.view.crosshair_entity = { type: "husk", distance: 2.7, in_reach: true };
  expect(defense.next(f, true)?.skill).toBe("defend");
  f.view.crosshair_entity = null;
  defense.observe(f);
  expect(defense.next(f, true)?.skill).toBe("face_threat");
});

test("each sprint needs a fresh strip of known floor and a clear view", async () => {
  const { scene } = encounter("husk", () => true);
  const defense = new SelfDefense();
  const turn = defense.next(scene.observe(), true)!;
  await scene.act(turn.command);
  defense.completed(turn.skill);
  const f = scene.observe();
  for (const floor of [
    undefined,
    [],
    ["minecraft:grass_block", "minecraft:ice"],
  ]) {
    if (floor) f.view.visible_floor_ahead = floor;
    expect(defense.next(f, clearStep(f))?.command).toMatchObject({
      tool: "move",
      args: { gait: "sneak" },
    });
  }
  f.view.visible_floor_ahead = ["minecraft:grass_block"];
  f.view.visible = [{ type: "husk", yaw: 0, distance: 2 }];
  expect(defense.next(f, true)?.skill).toBe("check_retreat");
  f.view.visible = [];
  expect(defense.next(f, false)?.skill).toBe("check_retreat");
  f.view.crosshair = { ...f.view.blocks[0]!, face: "South", in_range: true };
  expect(defense.next(f, clearStep(f))?.skill).toBe("check_retreat");
  f.view.crosshair = null;
  const move = defense.next(f, clearStep(f))!;
  expect(move.command).toMatchObject({
    tool: "move",
    args: { gait: "sprint", duration_ms: 350 },
  });
  defense.completed(move.skill);
  f.view.pitch = 0;
  f.view.blocks = [];
  delete f.view.visible_floor_ahead;
  const check = defense.next(f, clearStep(f))!;
  expect(check.command).toEqual({ tool: "look", args: { yaw: 0, pitch: 50 } });
  defense.completed(check.skill);
  expect(defense.next(f, clearStep(f))?.skill).toBe("check_retreat");
});

test("an airborne retreat looks once more for a landing and never steps midair", async () => {
  for (const lands of [true, false]) {
    const { scene } = encounter("husk", () => true);
    let reads = 0;
    const controller = new EmbodiedAgentController(
      {
        observe: async () => {
          const f = scene.observe();
          if (scene.actions.length === 1) {
            reads++;
            f.view.on_ground = lands && reads === 2;
            f.view.crosshair = { ...f.view.blocks[0]!, in_range: true };
          }
          return f;
        },
        act: (command) => scene.act(command),
      },
      { choose: async () => ({ choice: "request_plan", confidence: 1 }) }
    );
    const result = await controller.run({
      objective: "survive",
      max_actions: 2,
    });
    expect(result).toMatchObject({
      landing_rechecks: 1,
      actions: 2,
      model_calls: 0,
    });
    expect(reads).toBe(2);
    expect(scene.moves).toEqual(lands ? [180] : []);
    expect(scene.actions[1]?.tool).toBe(lands ? "move" : "look");
  }
});

function pressure() {
  const { scene } = encounter("husk", () => true);
  const f = scene.observe();
  f.view.health = 14;
  f.view.visible = [
    { type: "husk", yaw: -30, distance: 3.2 },
    { type: "zombie", yaw: 20, distance: 3.7 },
  ];
  return f;
}

function exitView() {
  const f = pressure();
  f.view.visible = [];
  f.view.pitch = 50;
  f.view.visible_floor_ahead = ["minecraft:grass_block"];
  f.view.crosshair = { ...f.view.blocks[0]!, in_range: true };
  return f;
}

test("early positioning requires a healthy player, flanking mobs, and time to turn back", () => {
  const f = pressure();
  const defense = new SelfDefense(true);
  expect(defense.next(f, true)?.command).toEqual({
    tool: "look",
    args: { yaw: 175, pitch: 50 },
  });
  expect(defense.next(f, true, true, false)?.skill).toBe("face_threat");
  f.view.health = 10;
  expect(defense.next(f, true)?.skill).toBe("face_threat");
  delete f.view.health;
  expect(defense.next(f, true)?.skill).toBe("face_threat");
  f.view.health = 14;
  const second = f.view.visible[1]!;
  second.yaw = -18;
  expect(defense.next(f, true)?.skill).toBe("face_threat");
  second.yaw = 20;
  second.type = "player";
  expect(defense.next(f, true)?.skill).toBe("face_threat");
  second.type = "zombie";
  f.view.crosshair_entity = { type: "husk", distance: 2, in_reach: true };
  expect(defense.next(f, true)?.skill).toBe("defend");
  second.type = "creeper";
  expect(defense.next(f, true)?.skill).toBe("turn_away");
});

test("a voluntary move takes one checked sprint, looks back and waits for a lull", async () => {
  const f = pressure();
  const exit = exitView();
  const views = [f, exit, { ...exit, view: { ...exit.view, pitch: 0 } }, f, f];
  const commands: Command[] = [];
  const controller = new EmbodiedAgentController(
    {
      observe: async () => structuredClone(views.shift()!),
      act: async (c) => {
        commands.push(c);
        return "completed";
      },
    },
    { choose: async () => ({ choice: "request_plan", confidence: 1 }) }
  );
  const result = await controller.run({
    max_actions: 4,
    max_model_calls: 0,
    proactive_reposition: true,
  });
  expect(result).toMatchObject({
    position_checks: 1,
    reposition_moves: 1,
    actions: 4,
    model_calls: 0,
  });
  expect(commands.slice(0, 3)).toEqual([
    { tool: "look", args: { yaw: 175, pitch: 50 } },
    { tool: "move", args: { forward: 1, gait: "sprint", duration_ms: 350 } },
    { tool: "look", args: { yaw: 180, pitch: 12 } },
  ]);
  expect(commands[3]).toMatchObject({ tool: "look", args: { yaw: -30 } });
});

test("an unsafe exit or a rejected sprint preserves the emergency retreat", () => {
  for (const problem of [
    "wall",
    "unknown",
    "occupied",
    "airborne",
    "rejected",
  ]) {
    const defense = new SelfDefense(true);
    const exit = exitView();
    defense.completed("check_position");
    if (problem === "wall") exit.view.crosshair!.face = "North";
    if (problem === "unknown") delete exit.view.visible_floor_ahead;
    if (problem === "occupied")
      exit.view.visible = [{ type: "player", yaw: 5, distance: 2 }];
    if (problem === "airborne") exit.view.on_ground = false;
    defense.observe(exit);
    if (problem === "rejected") defense.failed("reposition");
    expect(defense.next(exit, clearStep(exit))?.skill).toBe("look_back");
    defense.completed("look_back");
    const f = pressure();
    defense.observe(f);
    expect(defense.next(f, true)?.skill).toBe("face_threat");
    f.view.health = 5;
    expect(defense.next(f, true)?.skill).toBe("turn_away");
  }
});

test("a fresh rear shove prompts a side check, then an obstructed exit restores the previous heading", () => {
  for (const yaw of [-20, 20]) {
    const f = pressure();
    f.view.visible = [{ type: "husk", distance: 2.5, yaw }];
    const defense = new SelfDefense(true);
    defense.observe(f);
    expect(defense.next(f, true)?.skill).toBe("face_threat");
    f.view.cursor = 1;
    f.view.events = [
      { kind: "damage", amount: 3, cause: "entityAttack", id: 1, push_yaw: 0 },
    ];
    defense.observe(f);
    const check = defense.next(f, true)!;
    const turn = yaw > 0 ? -90 : 90;
    expect(check.command).toEqual({
      tool: "look",
      args: { yaw: turn, pitch: 50 },
    });
    defense.completed(check.skill, check.command);
    const blocked = exitView();
    blocked.view.visible = [{ type: "player", distance: 2, yaw: 12 }];
    defense.observe(blocked);
    const back = defense.next(blocked, clearStep(blocked))!;
    expect(back.command).toEqual({
      tool: "look",
      args: { yaw: -turn, pitch: -38 },
    });
    defense.completed(back.skill);
    defense.observe(f);
    expect(defense.next(f, true)?.skill).toBe("face_threat");
  }
});

test("repositioning rearms only after three quiet views without fresh damage", () => {
  const defense = new SelfDefense(true);
  const f = pressure();
  defense.observe(f);
  const start = defense.next(f, true)!;
  defense.completed(start.skill, start.command);
  defense.completed("look_back");
  const quiet = exitView();
  defense.observe(quiet);
  defense.observe(quiet);
  quiet.view.cursor = 1;
  quiet.view.events = [
    { kind: "damage", amount: 3, cause: "entityAttack", id: 1 },
  ];
  defense.observe(quiet);
  defense.observe(quiet);
  defense.observe(quiet);
  expect(defense.next(f, true)?.skill).toBe("face_threat");
  defense.observe(quiet);
  expect(defense.next(f, true)?.skill).toBe("check_position");
});

test("a failed position check leaves no authority for a blind sprint", () => {
  const defense = new SelfDefense(true);
  defense.failed("check_position");
  expect(() => defense.next(exitView(), true)).toThrow("RETREAT_BLOCKED");
});

test("proactive positioning stays opt-in and avoids turning away inside three blocks", async () => {
  const f = pressure();
  expect(new SelfDefense().next(f, true)?.skill).toBe("face_threat");
  const enabled = new SelfDefense(true);
  f.view.visible[0]!.distance = 2.9;
  expect(enabled.next(f, true)?.skill).toBe("face_threat");
  f.view.visible[0]!.distance = 3;
  expect(enabled.next(f, true)?.skill).toBe("check_position");
  for (const plan of [
    { max_actions: 2, proactive_reposition: true },
    { max_actions: 3, duration_ms: 1000, proactive_reposition: true },
    { max_actions: 3 },
  ]) {
    const actions: Command[] = [];
    const result = await new EmbodiedAgentController(
      {
        observe: async () => structuredClone(f),
        act: async (c) => {
          actions.push(c);
          return "completed";
        },
      },
      { choose: async () => ({ choice: "request_plan", confidence: 1 }) }
    ).run(plan);
    expect(actions[0]).toMatchObject({ tool: "look", args: { yaw: -30 } });
    expect(result.position_checks).toBe(0);
  }
});

test("a newly visible creeper during an exit check preempts the voluntary move", () => {
  const f = exitView();
  f.view.visible = [{ type: "creeper", yaw: 15, distance: 2.5 }];
  const defense = new SelfDefense(true);
  defense.completed("check_position");
  defense.observe(f);
  expect(defense.next(f, true)?.skill).toBe("turn_away");
});

test("after a successful side sprint, face the departure point and reassess", () => {
  const defense = new SelfDefense(true);
  const f = pressure();
  f.view.visible = [{ type: "husk", yaw: 15, distance: 2.5 }];
  defense.observe(f);
  f.view.cursor = 1;
  f.view.events = [
    { kind: "damage", id: 1, amount: 3, cause: "entityAttack", push_yaw: 0 },
  ];
  defense.observe(f);
  const check = defense.next(f, true)!;
  expect(check.command).toMatchObject({ tool: "look", args: { yaw: -90 } });
  defense.completed(check.skill, check.command);
  const exit = exitView();
  exit.view.cursor = 1;
  defense.observe(exit);
  const move = defense.next(exit, clearStep(exit))!;
  expect(move.skill).toBe("reposition");
  expect(move.command).toMatchObject({
    tool: "move",
    args: { gait: "sprint", duration_ms: 450 },
  });
  defense.completed(move.skill, move.command);
  exit.view.pitch = 0;
  defense.observe(exit);
  expect(defense.next(exit, true)?.command).toEqual({
    tool: "look",
    args: { yaw: 180, pitch: 12 },
  });
});

test("after a hit only a matching push can favor a visible distant mob over a damage sweep", () => {
  for (const [proactive, push, expected] of [
    [true, -180, "follow_threat"],
    [false, -180, "search_threat"],
    [true, 0, "search_threat"],
    [true, 90, "search_threat"],
  ] as const) {
    const f = pressure();
    const d = new SelfDefense(proactive);
    d.observe(f);
    d.completed("defend", { tool: "attack", args: { if_mob: "husk" } });
    f.view.visible = [{ type: "husk", distance: 5.6, yaw: 15, pitch: -15 }];
    f.view.cursor = 1;
    f.view.events = [
      {
        kind: "damage",
        amount: 3,
        id: 1,
        cause: "entityAttack",
        push_yaw: push,
      },
    ];
    d.observe(f);
    const action = d.next(f, true)!;
    expect(action.skill).toBe(expected);
    expect(action.command.tool).toBe("look");
    if (expected === "follow_threat") {
      expect(action.command).toEqual({
        tool: "look",
        args: { yaw: 15, pitch: -15 },
      });
      d.completed(action.skill, action.command);
      d.observe(f);
      expect(d.next(f, true)?.skill).toBe("follow_threat");
    }
  }
});

test("a narrow pair can trigger a checked exit after a hit, never at the expense of a ready defense", () => {
  const f = pressure();
  f.view.visible[0]!.yaw = 4;
  f.view.visible[0]!.distance = 3.5;
  f.view.visible[1]!.yaw = 14;
  const d = new SelfDefense(true);
  d.observe(f);
  expect(d.next(f, true)?.skill).toBe("face_threat");
  const hit = { tool: "attack", args: { if_mob: "husk" } } as const;
  d.completed("defend", hit);
  d.observe(f);
  expect(d.next(f, true)).toEqual({
    skill: "check_position",
    positioning: "cluster",
    command: { tool: "look", args: { yaw: -171, pitch: 50 } },
  });
  expect(d.next(f, true, true, false)?.skill).toBe("face_threat");
  f.view.crosshair_entity = { type: "husk", distance: 2.9, in_reach: true };
  expect(d.next(f, true)?.skill).toBe("defend");
  f.view.crosshair_entity = null;
  f.view.visible[0]!.distance = 2.9;
  expect(d.next(f, true)?.skill).toBe("face_threat");
  f.view.visible[0]!.distance = 3.4;
  expect(d.next(f, true)?.skill).toBe("face_threat");
  f.view.visible[0]!.distance = 3.5;
  d.failed("defend");
  expect(d.next(f, true)?.skill).toBe("face_threat");
});

test("a first escape can preserve an unused counter without granting another one", () => {
  for (const proactive of [true, false]) {
    const f = encounter("husk", () => true).scene.observe();
    f.inventory.slots = [{ type: "minecraft:iron_sword", slot: 0, count: 1 }];
    f.view.visible.push({ type: "husk", distance: 4.3, yaw: 15 });
    const d = new SelfDefense(proactive);
    d.observe(f);
    expect(d.next(f, true)?.skill).toBe("turn_away");
    d.completed("turn_away");
    d.completed("retreat");
    d.completed("retreat");
    d.completed("look_back");
    f.view.crosshair_entity = { type: "husk", distance: 2.4, in_reach: true };
    d.observe(f);
    expect(d.next(f, true, false)?.skill).toBe("turn_away");
    expect(d.next(f, true)?.skill).toBe(proactive ? "counter" : "turn_away");
    if (proactive) {
      d.completed("counter");
      expect(d.next(f, true)?.skill).toBe("turn_away");
    }
  }
});

function pursued(proactive = true) {
  const f = encounter("husk", () => true).scene.observe();
  f.view.visible[0]!.distance = 3.1;
  f.view.crosshair_entity = { type: "husk", distance: 2.5, in_reach: true };
  f.inventory.slots = [{ type: "minecraft:iron_sword", slot: 0, count: 1 }];
  const d = new SelfDefense(proactive);
  d.observe(f);
  d.completed("counter");
  for (let i = 0; i < 2; i++) {
    expect(d.next(f, true)?.skill).toBe("turn_away");
    d.completed("turn_away");
    d.completed("retreat");
    d.completed("retreat");
    d.completed("look_back");
    d.observe(f);
  }
  return { d, f };
}

test("after two escapes a lone pursuer can trigger only one immediate response", () => {
  for (const outcome of ["failed", "completed"] as const) {
    const { d, f } = pursued();
    const response = d.next(f, true)!;
    expect(response).toEqual({
      skill: "retreat_counter",
      command: { tool: "attack", args: { if_mob: "husk" } },
    });
    expect(d.next(f, true)).toEqual(response);
    d[outcome](response.skill);
    d.observe(f);
    expect(() => d.next(f, true)).toThrow("RETREAT_STALLED");
  }
});

test("post-retreat defense never waits, chases, equips, or acts on ambiguous sightings", () => {
  const disabled = pursued(false);
  expect(() => disabled.d.next(disabled.f, true)).toThrow("RETREAT_STALLED");
  const { d, f } = pursued();
  expect(() => d.next(f, true, false)).toThrow("RETREAT_STALLED");
  for (const change of [
    (v: Frame["view"]) => {
      v.health = 3;
    },
    (v: Frame["view"]) => {
      v.on_ground = false;
    },
    (v: Frame["view"]) => {
      v.crosshair_entity = null;
    },
    (v: Frame["view"]) => {
      v.crosshair_entity!.in_reach = false;
    },
    (v: Frame["view"]) => {
      v.crosshair_entity!.distance = 3.1;
    },
    (v: Frame["view"]) => {
      v.crosshair_entity!.type = "player";
    },
    (v: Frame["view"]) => {
      v.visible = [];
    },
    (v: Frame["view"]) => {
      v.visible[0]!.type = "zombie";
    },
    (v: Frame["view"]) => {
      v.visible.push({ type: "husk", distance: 4.8, yaw: 20 });
    },
    (v: Frame["view"]) => {
      v.visible.push({ type: "creeper", distance: 5, yaw: 30 });
    },
  ]) {
    const copy = structuredClone(f);
    change(copy.view);
    expect(() => d.next(copy, true)).toThrow("RETREAT_STALLED");
  }
  f.inventory.selected_slot = 1;
  expect(() => d.next(f, true)).toThrow("RETREAT_STALLED");
});

test("knockback permits three current looks only after a completed defense", () => {
  const f = encounter("husk", () => true).scene.observe();
  f.view.health = 20;
  f.view.visible = [{ type: "husk", distance: 4.6, yaw: 7, pitch: -2 }];
  f.view.crosshair_entity = { type: "husk", distance: 4, in_reach: false };
  const defense = new SelfDefense();
  const hit = { tool: "attack", args: { if_mob: "husk" } } as const;
  defense.observe(f);
  expect(defense.next(f, true)).toBeUndefined();
  defense.failed("defend");
  expect(defense.next(f, true)).toBeUndefined();
  defense.completed("defend", hit);
  for (const yaw of [7, 3, -2]) {
    f.view.visible[0]!.yaw = yaw;
    defense.observe(f);
    const response = defense.next(f, true);
    expect(response).toMatchObject({
      skill: "follow_threat",
      command: { tool: "look", args: { yaw, pitch: -2 } },
    });
    defense.completed(response!.skill, response!.command);
  }
  defense.observe(f);
  expect(defense.next(f, true)).toBeUndefined();
  f.view.crosshair_entity = { type: "husk", distance: 2, in_reach: true };
  expect(defense.next(f, true)?.skill).toBe("defend");
});

test("losing a sighting, low health or a new urgent threat ends distant follow-up", () => {
  const f = encounter("husk", () => true).scene.observe();
  const far = { type: "husk", distance: 5, yaw: -4 };
  for (const reason of [
    "hidden",
    "other",
    "outside",
    "low",
    "creeper",
    "near",
  ]) {
    const defense = new SelfDefense();
    defense.completed("defend", { tool: "attack", args: { if_mob: "husk" } });
    f.view.health = reason === "low" ? 6 : 20;
    f.view.visible =
      reason === "hidden"
        ? []
        : reason === "other"
          ? [{ ...far, type: "zombie" }]
          : reason === "outside"
            ? [{ ...far, distance: 6.1 }]
            : [far];
    if (reason === "creeper" || reason === "near")
      f.view.visible.push({
        type: reason === "near" ? "zombie" : "creeper",
        distance: 2,
        yaw: 10,
      });
    defense.observe(f);
    const response = defense.next(f, true);
    if (reason === "creeper" || reason === "near") {
      expect(response?.skill).toBe(
        reason === "near" ? "face_threat" : "turn_away"
      );
      continue;
    }
    expect(response).toBeUndefined();
    f.view.visible = [far];
    f.view.health = 20;
    defense.observe(f);
    expect(defense.next(f, true)).toBeUndefined();
  }
});

test("losing contact at a steep pitch permits exactly one forward look", () => {
  for (const pitch of [58, -48]) {
    for (const outcome of ["completed", "failed"] as const) {
      const d = new SelfDefense(true);
      const f = exitView();
      f.view.health = 8;
      f.view.pitch = pitch;
      f.view.visible = [{ type: "item", yaw: 0, distance: 1.6 }];
      d.observe(f);
      expect(d.next(f, true)).toBeUndefined();
      d.completed("defend", { tool: "attack", args: { if_mob: "husk" } });
      d.observe(f);
      const turn = d.next(f, true)!;
      expect(turn).toEqual({
        skill: "recover_view",
        command: { tool: "look", args: { yaw: 0, pitch: 15 - pitch } },
      });
      expect(d.next(f, true)).toEqual(turn);
      d[outcome](turn.skill);
      d.observe(f);
      expect(d.next(f, true)).toBeUndefined();
      f.view.visible = [{ type: "husk", distance: 4.8, yaw: 0 }];
      d.observe(f);
      expect(d.next(f, true)).toBeUndefined();
    }
  }
});

test("camera recovery requires opt-in, a completed defense and a steep first loss above 6 HP", () => {
  for (const reason of [
    "disabled",
    "failed",
    "low",
    "unknown",
    "level",
    "missed",
  ]) {
    const d = new SelfDefense(reason !== "disabled");
    const f = exitView();
    if (reason === "low") f.view.health = 6;
    if (reason === "unknown") delete f.view.health;
    if (reason === "level") f.view.pitch = 25;
    d.observe(f);
    if (reason === "failed") d.failed("defend");
    else d.completed("defend", { tool: "attack", args: { if_mob: "husk" } });
    d.observe(f);
    if (reason === "missed") d.observe(f);
    expect(d.next(f, true)).toBeUndefined();
    f.view.health = 14;
    f.view.pitch = 50;
    d.observe(f);
    expect(d.next(f, true)).toBeUndefined();
  }
});

test("a reach check requires an aligned post-hit target just outside reach and no damage search", () => {
  for (const reason of [
    "valid",
    "wrong",
    "far",
    "off_axis",
    "steep",
    "closer",
    "damage",
    "unarmed",
    "low",
  ]) {
    const d = new SelfDefense(true);
    const f = exitView();
    d.observe(f);
    if (reason !== "unarmed")
      d.completed("defend", { tool: "attack", args: { if_mob: "husk" } });
    if (reason === "low") f.view.health = 6;
    f.view.crosshair_entity = {
      type: reason === "wrong" ? "player" : "husk",
      distance: reason === "far" ? 3.6 : 3,
      in_reach: false,
    };
    f.view.visible = [
      {
        type: "husk",
        distance: 3.5,
        yaw: reason === "off_axis" ? 10 : -3,
        pitch: reason === "steep" ? -20 : -10,
      },
    ];
    if (reason === "closer")
      f.view.visible.push({ type: "zombie", distance: 2, yaw: 20 });
    if (reason === "damage") {
      f.view.cursor = 1;
      f.view.events = [
        { id: 1, kind: "damage", amount: 3, cause: "entityAttack" },
      ];
    }
    d.observe(f);
    expect(d.recheckReach(f)).toBe(reason === "valid");
    expect(d.recheckReach(f)).toBe(false);
  }
});

test("a post-hit camera correction must fit in the three tracking turns", () => {
  for (const turns of [2, 3]) {
    const d = new SelfDefense(true);
    const f = exitView();
    d.observe(f);
    d.completed("defend", { tool: "attack", args: { if_mob: "husk" } });
    f.view.visible = [{ type: "husk", distance: 5, yaw: 8, pitch: -2 }];
    for (let i = 0; i < turns; i++) {
      d.observe(f);
      const follow = d.next(f, true)!;
      expect(follow.skill).toBe("follow_threat");
      d.completed(follow.skill, follow.command);
    }
    f.view.visible = [];
    d.observe(f);
    expect(d.next(f, true)?.skill).toBe(
      turns === 2 ? "recover_view" : undefined
    );
  }
});

test("fresh hazards, live sightings and incoming damage preempt a camera reset", () => {
  for (const [type, skill] of [
    ["creeper", "turn_away"],
    ["zombie", "face_threat"],
    ["husk", "follow_threat"],
    ["damage", "search_threat"],
  ] as const) {
    const d = new SelfDefense(true);
    const f = exitView();
    d.observe(f);
    d.completed("defend", { tool: "attack", args: { if_mob: "husk" } });
    if (type === "damage") {
      f.view.cursor = 1;
      f.view.events = [
        {
          id: 1,
          kind: "damage",
          amount: 3,
          cause: "entityAttack",
          push_yaw: 90,
        },
      ];
    } else
      f.view.visible = [{ type, distance: type === "husk" ? 5 : 3, yaw: 10 }];
    d.observe(f);
    expect(d.next(f, true)?.skill).toBe(skill);
  }
});
