import { BaseTool } from "../base/tool.js";
import type { InputSchema } from "../../types.js";
import type { GoalService } from "../../controller/goals.js";
export class AgentGoalTool extends BaseTool {
  readonly name = "agent_goal";
  readonly description =
    "Run bounded physical goals for a named character. start requires request_id, agent or agent_id, and goal: follow {entity_id,distance?}, farm {position}, retreat {entity_types?,distance?}, protect {player or player_entity_id,follow_distance?,max_chase_distance?,aggression_ttl_ms?,lost_contact_timeout_ms?,allow_player_retaliation?,defensive_movement?,engage_hostiles?,hostile_radius?,persistent?,navigation?,resupply?}, hunt {players,head_start_ms?,until?,respawn_grace_ms?,arena?,allow_retaliation?,aggression_ttl_ms?,give_up_after_ms?,announce?}. Hunt searches for, pursues and fights the named players (1..8 exact names) with real weapons: it waits out head_start_ms (default 10000) facing the ground, then rules search (last sightings, then sweeps of the arena or the start area) and sprint after a quarry in view, and Jev chooses weapons, healing or escape in contact (within 6 blocks, several quarries in view, or a blocked pursuit). Sight is perception only, plus hearing within 8 blocks; hidden positions are never targeted. Only a named, living quarry in view, inside the optional arena {center,radius} and past its respawn_grace_ms (default 30000; striking the hunter forfeits grace) can be struck; non-quarry players are never struck unless allow_retaliation is mobs_and_players (default mobs: only mobs that hit the hunter). A kill counts only when the hunter's own hit or arrow kills the quarry. until all_killed (default) or first_kill completes the goal; limit keeps hunting respawned quarries until the goal limit. Losing a quarry means searching, not escalation; give_up_after_ms escalates QUARRY_LOST, six failed searches in a row escalate SEARCH_EXHAUSTED. announce (default true) tells quarries in chat and on screen. Hunt requires Jev; an agent-role principal may hunt only its own characters. Protect escorts continuously until its limit and only retaliates against attackers that damaged its player or itself, witnessed or noticed nearby (within 8 blocks, never through walls; a melee hit on itself is felt from within reach); player retaliation defaults true (set allow_player_retaliation:false to never fight players); the ward itself is never a target. Opt-in engage_hostiles also treats witnessed hostile monster-family mobs within hostile_radius (default 8) of the player as attackers before they strike; neutral, named and player entities never qualify. Against a flying attacker the guardian holds position and strikes as it swoops into reach; guarded bow shots reach 24 blocks. With a shield in its offhand, the guardian blocks (Bedrock sneak) whenever a confirmed attacker's hit or a projectile is imminent, lowering it only to strike or move. The guardian turns toward hits, keeps facing a known attacker that backs off (glancing back at its player), glances back at its player during long fights, and paths around obstacles when a straight step is blocked or the player is far. Opt-in persistent keeps guarding up to a 24 h limit: instead of escalating it rejoins after a server restart (restoring checkpointed armor and held items), respawns, restocks from an optional resupply chest, and walks to rejoin its player. Calm escort runs continuously under a renewable native intent. navigation.recovery defaults to walk_then_teleport for persistent protection and never otherwise: teleport requires confirmed navigation failure after distinct recovery attempts or sustained extreme separation, a safe landing spot and a cooldown. Losing sight alone never teleports. navigation.recovery:never disables automatic teleports. Persistent protection finds its player by name, so use player rather than player_entity_id. Experimental defensive_movement (default false) lets Jev pre-arm a conditional sidestep/backstep while watching or engaging in melee. Jev receives visible enemy health/motion and recent damage to weigh finishing an attacker against regrouping. Low health is an urgent risk signal, not an attack ban; Jev can choose offense, healing or evasion while the guardian is alive. max_chase_distance is a pursuit leash: beyond it the guardian still fights attackers within 4 blocks of itself, never chases others, and only steps back toward the ward; regroup returns it inside. Incoming melee pressure interrupts bow charging for a fresh decision. Native visible-threat estimates trigger bounded movement each tick; incoming forecasts are incomplete estimates, never attack permission or guaranteed dodges. Jev is consulted only when something is happening; a calm moment (no recent damage or hostile sighting and no incoming threat) follows rules: regroup inside the leash, drink a healing potion at 10 HP or less, follow a ward who walks off, else watch; Jev is checked in with at most every calm_check_ms (default 15000, 0 = never) when more than one option exists. Protect requires Jev (decision defaults to jev), chooses supported inventory items and bounded escape or escape-then-recover bundles, and reports impaired coverage. Protect rejects auto/rules and has no rules fallback; Jev can reassess with fresh observations up to three times within 2500 ms before escalating. Known combat visibility failures reobserve and ask Jev again for at most 12 attempts or 5000 ms; noncritical recovery permits escort/watch. Default model budget is 300, configurable up to 10000. Returns goal_id immediately; monitor with wait {goal_id,wait_ms?} (0..10000 ms) until terminal, or poll status/list. needs_plan includes protection.escalation with reason and observed context; inspect last_behavior/decision and create a revised goal. No automatic planner or client wake-up. pause waits for native work to stop and releases control for manual actions; resume reclaims control and revalidates the world. update replaces behavior while paused; cancel stops the goal. One goal per character. Goals survive client disconnects within their original duration, but not bridge restarts. Only persistent protect goals recover automatically. Terminal receipts retained 10 minutes. Farm requires allow_block_breaking:true. Only conservative dry-ground movement supported. For follow/farm/retreat, decision:auto uses rules for one eligible action and optional Jev for ambiguity; rules never calls a model; jev requires server credentials. Direct agent calls/jobs receive CONTROL_IN_USE while a goal owns the character. Follow completes on reaching distance; it is not an indefinite escort.";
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
            enum: ["follow", "farm", "retreat", "protect", "hunt"],
          },
          player: {
            type: "string",
            description:
              "Exact actual player name, visible at protection start",
          },
          players: {
            type: "array",
            items: { type: "string", description: "Exact player name" },
            description: "Hunt: 1..8 exact names of the players to hunt",
          },
          head_start_ms: {
            type: "number",
            description:
              "Hunt: wait before pursuing or striking, 0..120000, default 10000",
          },
          until: {
            type: "string",
            description:
              "Hunt: first_kill or all_killed (default) complete the goal; limit hunts until the goal limit",
            enum: ["first_kill", "all_killed", "limit"],
          },
          respawn_grace_ms: {
            type: "number",
            description:
              "Hunt: a respawned quarry cannot be attacked for this long, 0..300000, default 30000",
          },
          arena: {
            type: "object",
            description:
              "Hunt: vertical cylinder that pursuit, search and strikes stay inside",
            required: ["center", "radius"],
            properties: {
              center: {
                type: "object",
                description: "Arena center",
                required: ["x", "y", "z"],
                properties: {
                  x: { type: "number", description: "X" },
                  y: { type: "number", description: "Y" },
                  z: { type: "number", description: "Z" },
                },
              },
              radius: { type: "number", description: "Radius 8..256" },
            },
          },
          allow_retaliation: {
            type: "string",
            description:
              "Hunt: self-defense against non-quarry attackers that hit the hunter; default mobs",
            enum: ["none", "mobs", "mobs_and_players"],
          },
          give_up_after_ms: {
            type: "number",
            description:
              "Hunt: escalate QUARRY_LOST after this long without a quarry in view, 10000..3600000",
          },
          announce: {
            type: "boolean",
            description:
              "Hunt: tell quarries in chat and on screen. Default true",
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
              "Protect pursuit leash from player, follow distance..32, default 20. Attackers within 4 blocks of the guardian may be fought beyond it",
          },
          aggression_ttl_ms: {
            type: "number",
            description:
              "How long an attacker stays confirmed after its last hit or sighting, 1000..300000 ms, default 30000",
          },
          lost_contact_timeout_ms: {
            type: "number",
            description: "Search timeout 1000..10000, default 5000",
          },
          engage_hostiles: {
            type: "boolean",
            description:
              "Protect: attack witnessed hostile mobs approaching the player before they strike. Default false",
          },
          calm_check_ms: {
            type: "number",
            description:
              "Protect: while calm, consult Jev at most this often (ms, 0..300000, default 15000; 0 = rules only)",
          },
          hostile_radius: {
            type: "number",
            description:
              "Protect: engage_hostiles radius around the player, 3..16, default 8",
          },
          persistent: {
            type: "boolean",
            description:
              "Protect: rejoin, respawn and resupply instead of escalating. Walk first, with explicit navigation recovery. Allows limits up to 24 h / 100000 actions. Default false",
          },
          navigation: {
            type: "object",
            description:
              "Protect: automatic recovery policy. Persistent defaults to walk_then_teleport; otherwise never.",
            required: ["recovery"],
            properties: {
              recovery: {
                type: "string",
                enum: ["walk_then_teleport", "never"],
                description:
                  "Walk first; teleport only after confirmed failure or sustained extreme separation. Teleport recovery requires persistent.",
              },
            },
          },
          resupply: {
            type: "object",
            description:
              "Protect (persistent only): chest to restock armor, shield, weapon, arrows, healing potions and food from after joining or respawning",
            required: ["x", "y", "z"],
            properties: {
              x: { type: "number", description: "X" },
              y: { type: "number", description: "Y" },
              z: { type: "number", description: "Z" },
            },
          },
          allow_player_retaliation: {
            type: "boolean",
            description:
              "Default true; only a player seen or noticed hitting the ward or guardian is fought. false never fights players",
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
            description:
              "100..300000, default 60000; persistent protect up to 86400000",
          },
          max_actions: {
            type: "number",
            description:
              "1..1000, default 100; persistent protect up to 100000",
          },
          max_model_calls: {
            type: "number",
            description: "0..10000, default 300; counts failed attempts too",
          },
        },
      },
      decision: {
        type: "string",
        description:
          "Protect and hunt: only jev, also the default. Other goals: default auto.",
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
