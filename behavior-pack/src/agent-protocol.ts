/** Agent wire contract. Keep the pack and bridge copies identical (tested). */
export interface Point {
  x: number;
  y: number;
  z: number;
}
export interface AgentProfile {
  mode: "off" | "manual" | "auto";
  name: string;
  spawn: Point;
  dimension: "overworld" | "nether" | "the_end";
  gamemode: "survival" | "creative" | "adventure";
}
export interface AgentInput {
  action:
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
  op: "command" | "lease" | "release";
  profile: AgentProfile;
  input: AgentInput;
}
export interface AgentAction {
  action_id: string;
  action: string;
  state: "running" | "completed" | "failed" | "cancelled";
  reason: string | null;
  elapsed_ticks: number;
  evidence: Record<string, unknown>;
}
export interface AgentSnapshot {
  identity: string;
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
