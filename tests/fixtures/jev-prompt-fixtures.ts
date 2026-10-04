import type { AgentObservation } from "../../src/agent/protocol.js";
export function promptFixture(
  kind: "melee" | "bow" | "heal"
): AgentObservation {
  const distant = kind === "bow",
    health = kind === "heal" ? 5 : 20;
  return {
    generation: "fixture",
    tick: 1,
    captured_at: Date.now(),
    self: {
      identity: "guard",
      agent_id: "guard",
      entity_id: "guard",
      generation: "fixture",
      lifecycle: "alive",
      player_name: "Guardian",
      display_name: "Guardian",
      health,
      position: { x: 0, y: 0, z: 0 },
      action: null,
    },
    camera: {
      eye: { x: 0, y: 1.6, z: 0 },
      yaw: 0,
      pitch: 0,
      fov: 80,
      maxDistance: 16,
    },
    visible: [
      {
        entity_id: "ward",
        type: "player",
        position: { x: -1, y: 0, z: 2 },
        distance: 2.2,
        bearing: 26,
      },
      {
        entity_id: "attacker",
        type: "husk",
        position: { x: 1, y: 0, z: distant ? 8 : 2 },
        distance: distant ? 8 : 2.2,
        bearing: -26,
      },
    ],
    blocks: [],
    inventory: {
      selected_slot: 0,
      slots: [
        {
          slot: 0,
          type: "minecraft:iron_sword",
          count: 1,
          capability: "melee",
          durability: 250,
          fingerprint: "sword",
        },
        {
          slot: 1,
          type: "minecraft:bow",
          count: 1,
          capability: "bow",
          durability: 384,
          fingerprint: "bow",
        },
        { slot: 2, type: "minecraft:arrow", count: 16, fingerprint: "arrows" },
        {
          slot: 3,
          type: "minecraft:potion",
          count: 1,
          capability: "healing",
          potion: { effect: "minecraft:healing", delivery: "Consume" },
          fingerprint: "potion",
        },
      ],
    },
    hunger: 20,
    effects: [],
    movement: { forward: true, backward: true, left: true, right: true },
    sampling: { rays: 45, entity_limit: 32, complete: false },
    protection: {
      registration: "r",
      player_entity_id: "ward",
      player_name: "Ward",
      observed_damage: 3,
      incomplete: false,
      events: [
        {
          event_id: "hit",
          tick: 1,
          expires_at: Date.now() + 10000,
          victim_id: "ward",
          attacker_id: "attacker",
          cause: "entityAttack",
          damage: 3,
        },
      ],
    },
  };
}
export function huntPromptFixture(
  kind: "melee" | "bow" | "heal"
): AgentObservation {
  const view = promptFixture(kind);
  delete view.protection;
  view.visible = view.visible.filter((e) => e.entity_id !== "ward");
  view.visible[0]!.type = "player";
  view.hunt = {
    registration: "h",
    quarry: [
      { name: "Quarry", entity_id: "attacker", state: "hunting", kills: 0 },
    ],
    kills: [],
    events: [],
    observed_self_damage: 0,
    observed_quarry_damage: 0,
    hunting_from: Date.now() - 1000,
    incomplete: false,
  };
  return view;
}
