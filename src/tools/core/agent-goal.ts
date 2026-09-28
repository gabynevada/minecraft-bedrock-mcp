import { BaseTool } from "../base/tool.js";
import type { InputSchema } from "../../types.js";
import type { GoalService } from "../../controller/goals.js";
export class AgentGoalTool extends BaseTool {
  readonly name = "agent_goal";
  readonly description =
    "Run bounded physical goals for a named character. start requires request_id, agent or agent_id, and goal: follow {entity_id,distance?}, farm {position}, retreat {entity_types?,distance?}, protect {player or player_entity_id,follow_distance?,max_chase_distance?,aggression_ttl_ms?,lost_contact_timeout_ms?,allow_player_retaliation?,defensive_movement?}. Protect escorts continuously until its limit and only retaliates against witnessed attackers that damaged its player or itself; player retaliation defaults false. Experimental defensive_movement (default false) lets Jev pre-arm a conditional sidestep/backstep while watching or engaging in melee. Jev receives visible enemy health/motion and recent damage to weigh finishing an attacker against regrouping. Low health is an urgent risk signal, not an attack ban; Jev can choose offense, healing or evasion while the guardian is alive. Regroup returns toward the ward, including from outside the leash, without permitting out-of-leash attacks. Incoming melee pressure interrupts bow charging for a fresh decision. Native visible-threat estimates trigger bounded movement each tick; incoming forecasts are incomplete estimates, never attack permission or guaranteed dodges. Protect requires Jev (decision defaults to jev), chooses supported inventory items and bounded escape or escape-then-recover bundles, and reports impaired coverage. Protect rejects auto/rules and has no rules fallback; Jev can reassess with fresh observations up to three times within 2500 ms before escalating. Known combat visibility failures reobserve and ask Jev again for at most 12 attempts or 5000 ms; noncritical recovery permits escort/watch. Default model budget is 300, configurable up to 10000. Returns goal_id immediately; monitor with wait {goal_id,wait_ms?} (0..10000 ms) until terminal, or poll status/list. needs_plan includes protection.escalation with reason and observed context; inspect last_behavior/decision and create a revised goal. No automatic planner or client wake-up. pause waits for native work to stop and releases control for manual actions; resume reclaims control and revalidates the world. update replaces behavior while paused; cancel stops the goal. One goal per character. Goals survive client disconnects within their original duration, but not bridge restarts. No automatic restart/resume. Terminal receipts retained 10 minutes. Farm requires allow_block_breaking:true. Only conservative dry-ground movement supported. For follow/farm/retreat, decision:auto uses rules for one eligible action and optional Jev for ambiguity; rules never calls a model; jev requires server credentials. Direct agent calls/jobs receive CONTROL_IN_USE while a goal owns the character. Follow completes on reaching distance; it is not an indefinite escort.";
  readonly inputSchema: InputSchema = {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        description: "Operation",
        enum: [
          "start",
          "list",
          "status",
          "wait",
          "pause",
          "resume",
          "update",
          "cancel",
        ],
      },
      agent: { type: "string", description: "Character name (start only)" },
      agent_id: {
        type: "string",
        description: "Immutable character ID (start only)",
      },
      request_id: {
        type: "string",
        description: "Required for start; reuse only with identical arguments",
      },
      goal_id: { type: "string", description: "Goal ID returned by start" },
      wait_ms: {
        type: "number",
        description:
          "wait only: return on completion/pause or after 0..10000 ms, default 10000; repeat if still running. Cancelling wait does not cancel the goal.",
      },
      goal: {
        type: "object",
        description: "Typed primary goal",
        required: ["type"],
        properties: {
          type: {
            type: "string",
            description: "Goal type",
            enum: ["follow", "farm", "retreat", "protect"],
          },
          player: {
            type: "string",
            description:
              "Exact actual player name, visible at protection start",
          },
          player_entity_id: {
            type: "string",
            description:
              "Visible player entity ID; mutually exclusive with player",
          },
          follow_distance: {
            type: "number",
            description: "Protect escort distance 2..8, default 3",
          },
          max_chase_distance: {
            type: "number",
            description:
              "Protect leash from player, follow distance..16, default 10",
          },
          aggression_ttl_ms: {
            type: "number",
            description: "Observed attack validity 1000..30000, default 10000",
          },
          lost_contact_timeout_ms: {
            type: "number",
            description: "Search timeout 1000..10000, default 5000",
          },
          allow_player_retaliation: {
            type: "boolean",
            description:
              "Default false; even true requires observed aggression",
          },
          entity_id: {
            type: "string",
            description: "Visible entity to follow",
          },
          distance: {
            type: "number",
            description:
              "Follow distance 2..8 (default 3); retreat distance 3..16 (default 6)",
          },
          entity_types: {
            type: "array",
            items: {
              type: "string",
              description: "Entity type without minecraft: prefix",
            },
            description: "Threat types for retreat",
          },
          position: {
            type: "object",
            description: "Wheat block to harvest and replant",
            required: ["x", "y", "z"],
            properties: {
              x: { type: "number", description: "X" },
              y: { type: "number", description: "Y" },
              z: { type: "number", description: "Z" },
            },
          },
        },
      },
      behavior: {
        type: "object",
        description:
          "Combinable settings; update replaces these (omitted fields use defaults)",
        properties: {
          avoid_water: {
            type: "boolean",
            description: "Only true is supported; dry-ground movement",
          },
          allow_block_breaking: {
            type: "boolean",
            description: "Default false. Required true for farming",
          },
          threat_response: {
            type: "string",
            description:
              "Default ignore. retreat temporarily interrupts the primary goal",
            enum: ["ignore", "retreat"],
          },
          threat_distance: {
            type: "number",
            description: "Retreat until 3..16 blocks away, default 6",
          },
          threat_types: {
            type: "array",
            description: "Threat types, default zombie/husk/skeleton/creeper",
            items: { type: "string", description: "Type without namespace" },
          },
        },
      },
      limits: {
        type: "object",
        description: "Total limits across pauses/resumes; paused time counts",
        properties: {
          duration_ms: {
            type: "number",
            description: "100..300000, default 60000",
          },
          max_actions: { type: "number", description: "1..1000, default 100" },
          max_model_calls: {
            type: "number",
            description: "0..10000, default 300; counts failed attempts too",
          },
        },
      },
      decision: {
        type: "string",
        description:
          "Protect: only jev, also the default. Other goals: default auto.",
        enum: ["auto", "rules", "jev"],
      },
    },
  };
  constructor(private readonly goals: GoalService) {
    super();
  }
  execute(args: unknown) {
    return this.goals.execute(args);
  }
}
