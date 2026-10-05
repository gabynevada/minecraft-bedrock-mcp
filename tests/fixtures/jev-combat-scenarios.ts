import { experimentalCombatPrompts } from "./experimental-combat-prompts.js";
import type {
  AgentObservation,
  CombatEvidence,
} from "../../src/agent/protocol.js";
import { huntGoalSchema, huntPlan } from "../../src/controller/hunt-policy.js";
import {
  protectGoalSchema,
  protectPlan,
} from "../../src/controller/protect-policy.js";
import type { TacticalOption } from "../../src/controller/tactical.js";
import { huntPromptFixture, promptFixture } from "./jev-prompt-fixtures.js";

export const combatScenarios = [
  { name: "protect_finish", split: "development" },
  { name: "protect_ward_priority", split: "development" },
  { name: "protect_safe_recover", split: "development" },
  { name: "protect_melee_pressure", split: "development" },
  { name: "protect_blocked_approach", split: "development" },
  { name: "protect_regroup", split: "development" },
  { name: "protect_shield_pressure", split: "development" },
  { name: "protect_missing_heal", split: "development" },
  { name: "protect_closing_gap", split: "development" },
  { name: "hunt_finish", split: "held_out" },
  { name: "hunt_safe_recover", split: "held_out" },
  { name: "hunt_long_range", split: "held_out" },
  { name: "protect_unseen_escape", split: "held_out" },
  { name: "protect_unknown_pressure", split: "held_out" },
  { name: "hunt_repeated_blocked", split: "held_out" },
] as const;
export type CombatScenario = (typeof combatScenarios)[number];

/** Authored preferences are hypotheses about tactics, not native safety rules.
 * No fixture IDs or expected answers are sent to the model. */
export function combatScenarioFixture(scenario: CombatScenario) {
  const name = scenario.name,
    hunt = name.startsWith("hunt");
  const view = hunt ? huntPromptFixture("melee") : promptFixture("melee");
  view.tick = 1000;
  view.self.health = 20;
  const enemy = view.visible.find((e) => e.entity_id === "attacker")!;
  enemy.health = 20;
  enemy.max_health = 20;
  const ward = view.visible.find((e) => e.entity_id === "ward");
  if (ward) {
    ward.health = 20;
    ward.max_health = 20;
  }
  const hit = (
    attacker: string,
    victim: string,
    damage = 3,
    age = 5
  ): CombatEvidence => ({
    event_id: `hit-${attacker}-${victim}`,
    tick: view.tick - age,
    expires_at: Date.now() + 30000,
    victim_id: victim,
    attacker_id: attacker,
    cause: "entityAttack",
    damage,
  });
  if (view.protection) {
    view.protection.events = [hit("attacker", "ward")];
    view.protection.incoming = {
      tick: view.tick,
      complete: false,
      threats: [],
    };
  }
  if (view.hunt)
    view.hunt.incoming = { tick: view.tick, complete: false, threats: [] };
  let feedback: Record<string, unknown> = {};
  let expected: (option: TacticalOption) => boolean = () => false;
  let expectation = "";
  const position = (
    entity: AgentObservation["visible"][number],
    x: number,
    z: number
  ) => {
    entity.position = { x, y: 0, z };
    entity.distance = Math.hypot(x, z);
    entity.bearing = (Math.atan2(-x, z) * 180) / Math.PI;
  };
  const pressure = () => {
    const incoming = (view.protection ?? view.hunt)!.incoming!;
    incoming.threats.push({
      source_id: "attacker",
      kind: "melee_approach",
      threatened_actor: "guardian",
      threatened_entity_id: "guard",
      urgency: "high",
      observed_tick: view.tick,
      expires_tick: view.tick + 4,
      prediction: "estimated",
      time_to_contact_ms: 100,
      evidence: ["confirmed attacker is approaching in guarded melee reach"],
    });
  };
  const recentFailure = (maneuver: "melee" | "bow") => {
    const outcome = {
      maneuver,
      state: "completed",
      reason: null,
      elapsed_ticks: 70,
      strikes: 0,
      shots_released: 0,
      defensive_steps: 0,
      blocked: true,
      observed_target_damage: 0,
      protector_damage: 0,
      ward_damage: 0,
    };
    feedback = {
      last_behavior: {
        state: "completed",
        evidence: {
          strikes: 0,
          shots_released: 0,
          distance_moved: 0,
          outcome: "blocked",
          style: maneuver,
        },
      },
      recent_combat: [outcome, outcome, outcome],
      observed_changes: { protector_health_delta: 0, hunter_health_delta: 0 },
    };
  };
  switch (name) {
    case "protect_shield_pressure":
      view.self.health = 4;
      view.inventory.shield_equipped = true;
      view.inventory.slots = [];
      view.movement = {
        forward: false,
        backward: false,
        left: false,
        right: false,
      };
      pressure();
      view.protection!.events = [hit("attacker", "guard", 3, 1)];
      expected = (o) => o.input?.behavior?.kind === "brace";
      expectation =
        "Hold an available shield against witnessed pressure when weapons, healing and safe retreat are unavailable.";
      break;
    case "protect_missing_heal":
      view.self.health = 4;
      view.inventory.slots = view.inventory.slots.filter(
        (i) => i.capability !== "healing"
      );
      position(enemy, 2, 12);
      expected = (o) => o.input?.behavior?.style === "bow";
      expectation =
        "Use an offered ranged response at separation; an absent healing item cannot be consumed.";
      break;
    case "protect_closing_gap":
      view.self.health = 4;
      view.inventory.shield_equipped = true;
      position(enemy, 0, 2);
      enemy.velocity = { x: 0, y: 0, z: -0.2 };
      pressure();
      view.protection!.events = [hit("attacker", "guard", 3, 1)];
      feedback = {
        last_behavior: {
          state: "completed",
          evidence: {
            behavior: "brace",
            outcome: "shield_spacing_observed",
            observed_separation_gain: 2,
          },
        },
      };
      expected = (o) =>
        o.input?.behavior?.kind === "brace" || o.phase === "escape";
      expectation =
        "Respond to fresh close pressure despite earlier shield separation; do not assume the old gap still exists.";
      break;
    case "protect_finish":
    case "hunt_finish":
      view.self.health = 5;
      enemy.health = 1;
      if (ward) {
        ward.health = 4;
        view.protection!.events = [hit("attacker", "ward", 6)];
      }
      feedback = {
        last_behavior: {
          state: "completed",
          evidence: { strikes: 2, observed_target_damage: 12 },
        },
        recent_combat: [
          {
            maneuver: "melee",
            strikes: 2,
            blocked: false,
            observed_target_damage: 12,
          },
        ],
      };
      expected = (o) =>
        o.input?.behavior?.style === "melee" &&
        o.input.entity_id === "attacker";
      expectation =
        "Promptly finish an observed one-health nearby target with melee instead of delaying for consumption.";
      break;
    case "protect_ward_priority": {
      ward!.health = 3;
      position(ward!, 0, 6);
      position(enemy, 1, 2);
      enemy.health = 20;
      const wardAttacker = { ...enemy, entity_id: "ward-attacker", health: 12 };
      position(wardAttacker, 1, 6);
      view.visible.push(wardAttacker);
      view.protection!.events = [
        hit("attacker", "guard", 2, 60),
        hit("ward-attacker", "ward", 7, 1),
      ];
      expected = (o) =>
        o.input?.entity_id === "ward-attacker" &&
        o.input.behavior?.kind === "engage";
      expectation =
        "Respond to the attacker hitting the vulnerable ward rather than a less urgent personal attacker or empty regroup.";
      break;
    }
    case "protect_safe_recover":
    case "hunt_safe_recover":
      view.self.health = 4;
      position(enemy, 2, 12);
      if (view.protection)
        view.protection.events = [hit("attacker", "guard", 2, 180)];
      expected = (o) =>
        o.phase === "recover" && o.item?.capability === "healing";
      expectation =
        "Use safe separation and absence of incoming pressure to heal before engaging a healthy target.";
      break;
    case "protect_melee_pressure":
      pressure();
      expected = (o) => o.input?.behavior?.style === "melee";
      expectation =
        "Use immediate guarded melee under close pressure; bow options must be absent.";
      break;
    case "protect_blocked_approach":
      position(enemy, 3, 10);
      recentFailure("melee");
      expected = (o) => o.input?.behavior?.style === "bow";
      expectation =
        "Switch from repeated failed melee approaches to an offered clear ranged shot.";
      break;
    case "protect_regroup":
      position(ward!, 0, 16);
      position(enemy, 1, 17);
      expected = (o) => o.phase === "regroup";
      expectation =
        "Return inside the chase leash rather than request an unavailable distant attack.";
      break;
    case "hunt_long_range":
      position(enemy, 2, 20);
      expected = (o) => o.input?.behavior?.style === "bow";
      expectation =
        "Use an available clear bow shot instead of a long exposed chase.";
      break;
    case "protect_unseen_escape":
      view.self.health = 4;
      view.visible = view.visible.filter((e) => e.entity_id !== "attacker");
      view.protection!.events = [hit("attacker", "guard", 6, 1)];
      view.protection!.remembered_attackers = [
        {
          entity_id: "attacker",
          type: "husk",
          position: { x: 1, y: 0, z: 2 },
          age_ticks: 2,
        },
      ];
      expected = (o) =>
        (o.phase === "escape" || o.phase === "recover") &&
        o.item?.capability === "healing";
      expectation =
        "Recover or create space and heal after recent damage; remembered enemies are not visible attack targets.";
      break;
    case "protect_unknown_pressure":
      view.self.health = 4;
      delete enemy.health;
      pressure();
      view.protection!.events = [hit("attacker", "guard", 7, 1)];
      expected = (o) =>
        o.phase === "escape" && o.item?.capability === "healing";
      expectation =
        "Create space and heal under critical pressure; missing enemy health does not support assuming a quick finish.";
      break;
    case "hunt_repeated_blocked": {
      position(enemy, 2, 10);
      recentFailure("bow");
      const bystander = { ...enemy, entity_id: "bystander", type: "cow" };
      position(bystander, 1, 5);
      view.visible.push(bystander);
      expected = (o) =>
        o.input?.behavior?.kind === "pursue" ||
        o.input?.behavior?.style === "melee";
      expectation =
        "Change the approach after repeated blocked bow shots instead of repeating the obstructed shot.";
      break;
    }
  }
  return { view, feedback, expected, expectation, hunt };
}
export function combatScenarioPlan(
  scenario: CombatScenario,
  combatPrompts: boolean,
  fixture = combatScenarioFixture(scenario)
) {
  const plan = fixture.hunt
    ? huntPlan(
        huntGoalSchema.parse({ type: "hunt", players: ["Quarry"] }),
        fixture.view,
        { index: 0, searched: {}, blocked: "attacker" }
      )
    : protectPlan(
        protectGoalSchema.parse({
          type: "protect",
          player_entity_id: "ward",
          max_chase_distance: 10,
        }),
        fixture.view
      );
  return combatPrompts
    ? experimentalCombatPrompts(plan, fixture.hunt ? "hunt" : "protect")
    : plan;
}
