/** Agent wire contract. Keep the pack and bridge copies identical (tested). */
export interface Point {
  x: number;
  y: number;
  z: number;
}
export interface AgentProfile {
  mode: "off" | "manual";
  name: string;
  spawn: Point;
  dimension: "overworld" | "nether" | "the_end";
  gamemode: "survival" | "creative" | "adventure";
}
export interface AgentAppearance {
  arm_size?: "Slim" | "Wide";
  skin_color?: { red: number; green: number; blue: number };
}
export interface AgentInput {
  action:
    | "create"
    | "release"
    | "list"
    | "inventory"
    | "remove"
    | "appearance"
    | "batch"
    | "join"
    | "rename"
    | "status"
    | "leave"
    | "navigate"
    | "move"
    | "turn"
    | "jump"
    | "equip"
    | "mine"
    | "place"
    | "interact"
    | "use"
    | "attack"
    | "stop"
    | "respawn";
  agent?: string;
  agent_id?: string;
  spawn?: Point;
  appearance?: AgentAppearance;
  steps?: AgentInput[];
  request_id?: string;
  name?: string;
  action_id?: string;
  position?: Point;
  entity_id?: string;
  yaw?: number;
  pitch?: number;
  speed?: number;
  tolerance?: number;
  timeout_ms?: number;
  duration_ms?: number;
  wait_ms?: number;
  forward?: number;
  strafe?: number;
  slot?: number;
  hotbar_slot?: number;
  face?: "Up" | "Down" | "North" | "South" | "East" | "West";
}
export interface AgentTask {
  type: "agentOp";
  id: string;
  identity: string;
  generation: string;
  expires: number;
  owner: string;
  /** Trusted bridge policy, separate from ephemeral controller lease. */
  access?: { role: "admin" | "agent"; principal: string; maxAgents?: number };
  op: "command" | "lease" | "release" | "cancel" | "perception";
  profile: AgentProfile;
  input: AgentInput;
}
export interface AgentAction {
  action_id: string;
  action: string;
  state: "queued" | "running" | "completed" | "failed" | "cancelled";
  reason: string | null;
  elapsed_ticks: number;
  evidence: Record<string, unknown>;
}
export interface AgentSnapshot {
  identity: string;
  agent_id?: string;
  name?: string;
  appearance?: AgentAppearance;
  appearance_revision?: number;
  applied_appearance?: AgentAppearance;
  recovery_error?: string;
  equipment_state?: string;
  generation: string;
  lifecycle: "absent" | "alive" | "dead";
  player_name: string | null;
  display_name: string | null;
  entity_id: string | null;
  position?: Point;
  head_position?: Point;
  rotation?: { x: number; y: number };
  dimension?: string;
  health?: number;
  selected_slot?: number;
  action: AgentAction | null;
  fresh_spawn?: boolean;
}

/** Restricted gameplay policy shared verbatim by bridge and pack. */
export const gameplayActions = [
  "create",
  "release",
  "list",
  "join",
  "rename",
  "appearance",
  "status",
  "inventory",
  "navigate",
  "move",
  "turn",
  "jump",
  "equip",
  "mine",
  "place",
  "interact",
  "use",
  "attack",
  "stop",
  "respawn",
  "batch",
] as const;
export function gameplayPolicyError(input: AgentInput): string | undefined {
  if (!(gameplayActions as readonly string[]).includes(input.action))
    return "FORBIDDEN_ACTION";
  if (input.spawn !== undefined) return "SPAWN_OVERRIDE_FORBIDDEN";
  if (input.action === "batch") {
    if (!input.steps?.length || input.steps.length > 64) return "INVALID_BATCH";
    for (const step of input.steps) {
      if (
        [
          "create",
          "release",
          "list",
          "join",
          "status",
          "inventory",
          "stop",
          "batch",
        ].includes(step.action) ||
        step.agent !== undefined ||
        step.agent_id !== undefined ||
        step.request_id !== undefined
      )
        return "INVALID_BATCH";
      const reason = gameplayPolicyError(step);
      if (reason) return reason;
    }
  }
  return undefined;
}
