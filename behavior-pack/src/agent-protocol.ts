// Generated from src/agent/protocol.ts by scripts/sync-pack-sources.mjs. Do not edit.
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
export interface NativeBehavior {
  kind:
    | "engage"
    | "recover"
    | "escort"
    | "escape"
    | "guard"
    | "brace"
    | "regroup"
    | "search"
    | "resupply"
    | "pursue";
  /** Jev-selected evasive melee movement relative to the tracked attacker. */
  maneuver?: "sidestep_left" | "sidestep_right" | "backstep";
  escape_direction?: "backward" | "left" | "right";
  registration: string;
  style?: "melee" | "bow";
  follow_distance?: number;
  /** Escort intent acceptance/renewal; locomotion runs under a short native lease. */
  continuous?: boolean;
}
export interface AgentInput {
  /** Internal goal-controller action; intentionally absent from the public schema. */
  behavior?: NativeBehavior;
  guard?: ActionGuard;
  item_use?: "consume" | "bow";
  action:
    | "block"
    | "shoot"
    | "chat"
    | "craft"
    | "wait"
    | "behavior"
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
  /** Set by the pack after validating the entire player request. */
  firstPerson?: true;
  /** Optional type check on the current crosshair. Never selects an entity. */
  if_mob?: (typeof defensiveMobs)[number];
  /** First-person, empty-hand crosshair checks. Never a target selector. */
  if_block?: string;
  if_open?: boolean;
  if_entity?: string;
  /** First-person placement on a visible upper face during a normal jump. */
  jump?: boolean;
  gait?: "walk" | "sprint" | "sneak";
  message?: string;
  recipe?: string;
  after?: number;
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
  access?: {
    role: "admin" | "agent";
    principal: string;
    playerId?: string;
    maxAgents?: number;
  };
  op:
    | "command"
    | "lease"
    | "release"
    | "cancel"
    | "perception"
    | "observe"
    | "delegate"
    | "protect"
    | "hunt";
  protection?: ProtectionConfig | null;
  hunt?: HuntConfig | null;
  /** Internal structured sensing profile; omitted preserves full observation. */
  observation_profile?: ObservationProfile | "glance";
  delegate_owner?: string;
  profile: AgentProfile;
  input: AgentInput;
}

export interface ObservedBlock {
  position: Point;
  block: string;
  states: Record<string, string | number | boolean>;
  face: string;
  distance: number;
  /** Visible top in block-local units. Only full solid tops qualify for sprints. */
  support?: { height: number; solid: boolean };
  /** Perpendicular clearance to the visible face of a thin door. */
  panel_clearance?: number;
}
export interface ActionGuard {
  generation: string;
  agent_id: string;
  tick: number;
  max_age_ticks: number;
  blocks?: {
    position: Point;
    block: string;
    states?: Record<string, string | number | boolean>;
  }[];
  safe_move?: boolean;
  item?: { slot: number; fingerprint: string };
  defense?: { registration: string; event_id: string; attacker_id: string };
  /** Hunt strike authority: target must be an active quarry of the registration. */
  hunt?: { registration: string; quarry_id: string };
}
export interface ProtectionConfig {
  registration: string;
  player?: string;
  player_entity_id?: string;
  max_chase_distance: number;
  aggression_ttl_ms: number;
  allow_player_retaliation: boolean;
  expires_at: number;
  /** Treat witnessed hostile mobs near the ward as confirmed attackers. */
  engage_hostiles?: boolean;
  hostile_radius?: number;
  /** Permit registration without sight and explicit, evidence-based recovery. */
  rejoin?: boolean;
  navigation_recovery?: "walk_then_teleport" | "never";
}
/** Native hunt assignment: pursue and fight the named players. */
export interface HuntConfig {
  registration: string;
  /** Exact names, resolved on every check: entity IDs change on relog. */
  players: string[];
  tracking: "sight" | "compass";
  /** Compass tracking: how often each quarry's position is revealed. */
  compass_interval_ms?: number;
  /** Head start: no pursuit or strike before this time. */
  hunting_from: number;
  /** A respawned quarry cannot be attacked for this long. */
  respawn_grace_ms: number;
  /** Under limit a killed quarry respawns into the hunt; otherwise it is out. */
  until: "first_kill" | "all_killed" | "limit";
  arena?: { center: Point; radius: number };
  allow_retaliation: "none" | "mobs" | "mobs_and_players";
  aggression_ttl_ms: number;
  expires_at: number;
  announce?: boolean;
}
export interface HuntQuarryView {
  name: string;
  entity_id?: string;
  state:
    | "hunting"
    | "killed"
    | "respawning"
    | "grace"
    | "offline"
    | "other_dimension"
    | "out_of_bounds";
  kills: number;
  grace_until?: number;
  last_seen?: { position: Point; tick: number };
  /** Compass tracking only: the latest revealed position. */
  ping?: { position: Point; tick: number };
}
/** A quarry death credited to the hunter's own hit or arrow. */
export interface HuntKill {
  kill_id: string;
  tick: number;
  quarry_id: string;
  name: string;
  cause: string;
}
export interface HuntView {
  registration: string;
  quarry: HuntQuarryView[];
  kills: HuntKill[];
  /** Hits on the hunter, for retaliation. */
  events: CombatEvidence[];
  observed_self_damage: number;
  observed_quarry_damage: number;
  incoming?: ThreatAssessment;
  hunting_from: number;
  incomplete: boolean;
  reason?: string;
}
export interface CombatEvidence {
  event_id: string;
  tick: number;
  expires_at: number;
  victim_id: string;
  attacker_id?: string;
  cause: string;
  damage: number;
}
export interface IncomingThreat {
  source_id: string;
  kind: "melee_approach" | "projectile_path";
  threatened_actor: "guardian" | "ward";
  threatened_entity_id: string;
  urgency: "watch" | "high";
  observed_tick: number;
  expires_tick: number;
  prediction: "estimated";
  /** Melee: estimated time to reach, NOT time to the next swing. */
  time_to_contact_ms: number;
  evidence: string[];
}
export interface ThreatAssessment {
  tick: number;
  complete: false;
  threats: IncomingThreat[];
}
export interface ProtectionView {
  registration: string;
  player_entity_id: string;
  player_name: string;
  reason?: string;
  events: CombatEvidence[];
  observed_damage: number;
  observed_self_damage?: number;
  incoming?: ThreatAssessment;
  incomplete: boolean;
  tracking?: {
    state: "tracking" | "searching";
    last_seen_tick: number;
    last_seen_position: Point;
    reacquisitions: number;
  };
  /** Confirmed attackers out of view: where each was last witnessed. */
  remembered_attackers?: {
    entity_id: string;
    type: string;
    position: Point;
    age_ticks: number;
  }[];
}
export interface ObservedItem {
  slot: number;
  type: string;
  count: number;
  fingerprint?: string;
  durability?: number;
  enchantments?: { id: string; level: number }[];
  potion?: { effect: string; delivery: string; duration?: number };
  capability?: "melee" | "bow" | "healing" | "regeneration" | "food";
}
/** Bounded, sampled first-person perception. Missing blocks/entities are unknown. */
export type ObservationProfile = "full" | "combat" | "escort" | "personal";
/** Fixed camera bounds shared by the native sampler and bridge renderer. */
const glanceWidth = 48,
  glanceHeight = 27,
  glanceTanX = Math.tan((40 * Math.PI) / 180);
export const glanceProjection = {
  width: glanceWidth,
  height: glanceHeight,
  maxDistance: 16,
  tanX: glanceTanX,
  tanY: (glanceTanX * glanceHeight) / glanceWidth,
} as const;
export interface GlanceObservation extends AgentObservation {
  /** Internal renderer input. Never forward the world-space rays to MCP. */
  glance?: { palette: string[]; rays: number[]; stride: number };
}
export interface AgentObservation {
  generation: string;
  tick: number;
  captured_at: number;
  self: AgentSnapshot;
  senses?: PlayerEvent[];
  camera: {
    eye: Point;
    yaw: number;
    pitch: number;
    fov: number;
    maxDistance: number;
  };
  crosshair?: ObservedBlock & Point;
  crosshair_entity?: { type: string; distance: number; in_reach: boolean };
  blocks: ObservedBlock[];
  visible: {
    entity_id: string;
    type: string;
    name?: string;
    position: Point;
    distance: number;
    bearing: number;
    /** First-person pitch delta to a visible point on this entity. */
    pitch?: number;
    /** Current visible readback only; absent means unknown. */
    health?: number;
    max_health?: number;
    velocity?: Point;
    facing?: Point;
  }[];
  inventory: {
    selected_slot: number;
    slots: ObservedItem[];
    /** Native offhand readback; omitted in lightweight escort observations. */
    shield_equipped?: boolean;
  };
  protection?: ProtectionView;
  hunt?: HuntView;
  hunger?: number;
  on_ground?: boolean;
  effects?: { id: string; amplifier: number; duration: number }[];
  movement: {
    forward: boolean;
    backward: boolean;
    left?: boolean;
    right?: boolean;
  };
  sampling: {
    rays: number;
    entity_limit: number;
    complete: false;
    profile?: ObservationProfile;
    /** Empty placeholders in these sections mean unknown, never clear/safe. */
    omitted?: ("blocks" | "visible" | "inventory" | "movement")[];
  };
}
export interface AgentAction {
  action_id: string;
  action: string;
  state: "queued" | "running" | "completed" | "failed" | "cancelled";
  reason: string | null;
  elapsed_ticks: number;
  evidence: Record<string, unknown>;
}
/** Live locomotion evidence, separate from the receipt accepting an intent. */
export interface NavigationView {
  state:
    | "idle"
    | "walking"
    | "routing"
    | "holding"
    | "airborne"
    | "searching"
    | "blocked"
    | "interrupted"
    | "expired";
  registration?: string;
  expires_tick?: number;
  target?: Point;
  remaining_distance?: number;
  full_path?: boolean;
  replans: number;
  failed_plans: number;
  stalled_ticks: number;
  useful_distance: number;
  recovery_attempts: number;
  teleports: number;
  reason?: string;
  last_teleport?: {
    reason: string;
    tick: number;
    stalled_ticks: number;
    recovery_attempts: number;
  };
}
export interface AgentSnapshot {
  navigation?: NavigationView;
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

/** Live first-person samples are attached to responses, never action history. */
export interface PlayerActionReceipt extends AgentSnapshot {
  observation?: AgentObservation;
  wait_events?: PlayerEvent[];
  /** Bridge time elapsed before requesting the sample, rounded down. */
  observation_after_ms?: number;
}

/** Restricted gameplay policy shared verbatim by bridge and pack. */
export const gameplayActions = [
  "behavior",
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

export type PlayerEvent =
  | {
      id: number;
      kind: "damage";
      amount: number;
      cause: string;
      /** Recent horizontal self-motion, in 45-degree steps relative to the current view. */
      push_yaw?: number;
    }
  | { id: number; kind: "chat"; from: string; message: string }
  | {
      id: number;
      kind: "block_break" | "block_place";
      direction: "front" | "back" | "left" | "right";
    };

/** Vanilla hostile types eligible for a guarded Player Mode attack. */
export const defensiveMobs = [
  "husk",
  "zombie",
  "zombie_villager",
  "drowned",
  "skeleton",
  "stray",
  "bogged",
] as const;

export const playerRecipes = [
  "oak_planks",
  "stick",
  "crafting_table",
  "torch",
] as const;

/** Same allowlist at both trust boundaries. No caller-supplied world targets,
 * guards, arbitrary sub-actions or privileged fields, even in a queued step. */
export function playerPolicyError(
  input: AgentInput,
  id: string,
  op: AgentTask["op"] = "command"
): string | undefined {
  const denied = "PLAYER_ACTION_FORBIDDEN";
  if (
    !id ||
    input.agent_id !== id ||
    (op !== "command" &&
      (!["lease", "cancel", "release", "perception", "observe"].includes(op) ||
        input.action !== "status"))
  )
    return denied;
  function valid(a: AgentInput, step: boolean): boolean {
    const keys = (extra: string[] = []) =>
      Object.keys(a).every(
        (k) =>
          k === "action" ||
          extra.includes(k) ||
          (!step && ["request_id", "wait_ms", "agent_id"].includes(k))
      );
    const between = (v: number | undefined, lo: number, hi: number) =>
      typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
    const duration = (max: number) =>
      Number.isInteger(a.duration_ms) && between(a.duration_ms, 50, max);
    switch (a.action) {
      case "status":
        return !step && keys(["action_id"]);
      case "stop":
      case "respawn":
        return !step && keys();
      case "place":
        return (
          keys(["jump"]) &&
          (a.jump === undefined || typeof a.jump === "boolean")
        );
      case "jump":
      case "mine":
      case "shoot":
        return keys();
      case "interact":
        if (keys()) return true;
        return (
          keys(["if_block", "if_entity", "if_open"]) &&
          ((typeof a.if_block === "string" &&
            /^minecraft:[a-z0-9_]{1,80}$/.test(a.if_block) &&
            a.if_entity === undefined &&
            (a.if_open === undefined || typeof a.if_open === "boolean")) ||
            (typeof a.if_entity === "string" &&
              /^[a-z0-9_]{1,80}$/.test(a.if_entity) &&
              a.if_entity !== "player" &&
              a.if_block === undefined &&
              a.if_open === undefined))
        );
      case "attack":
        return (
          keys(["if_mob"]) &&
          (a.if_mob === undefined ||
            defensiveMobs.some((mob) => mob === a.if_mob))
        );
      case "block":
        return keys(["duration_ms"]) && duration(5000);
      case "turn":
        return (
          keys(["yaw", "pitch"]) &&
          between(a.yaw, -180, 180) &&
          between(a.pitch, -180, 180)
        );
      case "move":
        return (
          keys(["forward", "strafe", "duration_ms", "gait"]) &&
          duration(3000) &&
          between(a.forward, -1, 1) &&
          between(a.strafe, -1, 1) &&
          ["walk", "sprint", "sneak"].includes(a.gait ?? "")
        );
      case "equip":
        return (
          keys(["slot", "hotbar_slot"]) &&
          Number.isInteger(a.slot) &&
          between(a.slot, 0, 35) &&
          Number.isInteger(a.hotbar_slot) &&
          between(a.hotbar_slot, 0, 8)
        );
      case "use":
        return keys(["duration_ms"]) && duration(5000);
      case "wait":
        return (
          !step &&
          keys(["duration_ms", "after"]) &&
          duration(10000) &&
          (a.after === undefined ||
            (Number.isSafeInteger(a.after) && a.after >= 0))
        );
      case "craft":
        return keys(["recipe"]) && playerRecipes.some((r) => r === a.recipe);
      case "chat":
        return (
          !step &&
          keys(["message"]) &&
          typeof a.message === "string" &&
          !!a.message.trim() &&
          a.message.length <= 160 &&
          !/^\s*\//.test(a.message) &&
          !/[§\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(a.message)
        );
      case "batch":
        return (
          !step &&
          keys(["steps"]) &&
          !!a.steps?.length &&
          a.steps.length <= 6 &&
          a.steps.every((s) => valid(s, true))
        );
      default:
        return false;
    }
  }
  return valid(input, false) ? undefined : denied;
}
