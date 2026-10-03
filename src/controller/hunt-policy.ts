import { z } from "zod";
import type {
  AgentInput,
  AgentObservation,
  CombatEvidence,
  Point,
} from "../agent/protocol.js";
import type { ChoiceQuestion } from "./jev.js";
import { clearShot, distance, itemChoices } from "./protect-policy.js";
import type { TacticalOption } from "./tactical.js";

const point = z
  .object({ x: z.number().int(), y: z.number().int(), z: z.number().int() })
  .strict();
export const huntGoalSchema = z
  .object({
    type: z.literal("hunt"),
    players: z
      .array(z.string().min(1).max(128))
      .min(1)
      .max(8)
      .refine(
        (p) => new Set(p).size === p.length,
        "Player names must be unique"
      )
      .describe("Exact names of the players to hunt"),
    tracking: z
      .literal("sight")
      .default("sight")
      .describe("Perception only, plus hearing within 8 blocks"),
    head_start_ms: z.number().int().min(0).max(120000).default(10000),
    until: z
      .enum(["first_kill", "all_killed", "limit"])
      .default("all_killed")
      .describe(
        "first_kill or all_killed complete the goal; limit hunts until the goal limit"
      ),
    respawn_grace_ms: z
      .number()
      .int()
      .min(0)
      .max(300000)
      .default(30000)
      .describe("A respawned quarry cannot be attacked for this long"),
    arena: z
      .object({ center: point, radius: z.number().min(8).max(256) })
      .strict()
      .optional()
      .describe("Pursuit, search and strikes stay inside this cylinder"),
    allow_retaliation: z
      .enum(["none", "mobs", "mobs_and_players"])
      .default("mobs")
      .describe(
        "Self-defense against non-quarry attackers that hit the hunter"
      ),
    aggression_ttl_ms: z.number().int().min(1000).max(300000).default(30000),
    give_up_after_ms: z
      .number()
      .int()
      .min(10000)
      .max(3600000)
      .optional()
      .describe("Escalate QUARRY_LOST after this long without sight"),
    announce: z.boolean().default(true),
  })
  .strict();
export type HuntGoal = z.infer<typeof huntGoalSchema>;
export interface HuntOption extends TacticalOption {
  /** Retaliation authority: the hit on the hunter. */
  evidence?: CombatEvidence;
  /** Hunt authority: the quarry's entity ID. */
  quarry?: string;
  /** A search waypoint at a quarry's last sighting, once searched. */
  sighting?: { name: string; tick: number };
}
export interface HuntPlan {
  questions: Record<string, ChoiceQuestion>;
  branches: Record<string, Record<string, HuntOption>>;
  state: unknown;
  reason?: string;
  /** Nothing to do yet: the phase to report while waiting. */
  waiting?: string;
  /** Rule-based choice made without a model call. */
  routine?: HuntOption;
}
/** Where to look next when no quarry is in sight. */
export interface SearchMemory {
  /** Sweep center without an arena: where the hunt began. */
  origin?: Point;
  /** Next sweep direction. */
  index: number;
  /** Per quarry, the last-sighting tick already searched. */
  searched: Record<string, number>;
  /** A quarry whose last pursuit failed: Jev weighs a bow or another try. */
  blocked?: string | undefined;
}
/** Within this range a quarry is in contact: Jev chooses the response. */
const CONTACT_RANGE = 6;
/** Matches the native guarded bow range. */
const BOW_RANGE = 24;
/** Damage this recent (10 s) means the hunter is under pressure. */
const PRESSURE_TICKS = 200;
/** Outside contact, drink a healing potion only at or below this health. */
const CALM_HEAL_AT = 10;
const LOW_HEALTH = 6;
type Visible = AgentObservation["visible"][number];
const flat = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.z - b.z);
function insideArena(goal: HuntGoal, p: Point): boolean {
  return !goal.arena || flat(p, goal.arena.center) <= goal.arena.radius;
}
function retaliable(goal: HuntGoal, e: Visible): boolean {
  return (
    goal.allow_retaliation !== "none" &&
    (e.type !== "player" || goal.allow_retaliation === "mobs_and_players")
  );
}
/** Melee, unarmed and bow bundles against one target, from real inventory. */
function strikes(
  view: AgentObservation,
  target: Visible,
  registration: string,
  label: string,
  incomingMelee: boolean,
  authority: Pick<HuntOption, "evidence" | "quarry">
): Record<string, HuntOption> {
  const self = view.self.position!,
    d = distance(self, target.position),
    items = itemChoices(view),
    phase = authority.quarry ? "engage" : "defend";
  const engage = (style: "melee" | "bow"): AgentInput => ({
    action: "behavior",
    entity_id: target.entity_id,
    position: { ...target.position, y: target.position.y + 1.4 },
    behavior: { kind: "engage", style, registration },
  });
  const choices: Record<string, HuntOption> = {};
  for (const item of items
    .filter((s) => s.capability === "melee" && s.fingerprint)
    .slice(0, 6))
    choices[`melee_${item.slot}`] = {
      description: `Equip ${item.type}, safely approach, track and strike ${label} for at most 3.5 seconds; durability=${item.durability}; enchantments=${JSON.stringify(item.enchantments ?? [])}`,
      phase,
      item,
      input: engage("melee"),
      ...authority,
    };
  if (!Object.keys(choices).length)
    choices["unarmed"] = {
      description: `Select an empty hand, safely approach and strike ${label}`,
      phase,
      input: engage("melee"),
      ...authority,
    };
  if (
    !incomingMelee &&
    d <= BOW_RANGE &&
    view.inventory.slots.some(
      (i) => i.type === "minecraft:arrow" && !i.potion && i.count > 0
    )
  )
    for (const item of items
      .filter((i) => i.capability === "bow" && i.fingerprint)
      .slice(0, 4))
      choices[`bow_${item.slot}`] = {
        description: `Equip ${item.type}, track, aim, charge and release one guarded shot at ${label}; impact is not guaranteed; distance=${d.toFixed(1)}; clear firing lane now=${clearShot(view, target)}; durability=${item.durability}`,
        phase,
        item,
        input: engage("bow"),
        ...authority,
      };
  // Bows first at range, melee first up close.
  return Object.fromEntries(
    Object.entries(choices).sort(([a], [b]) => {
      const rank = (key: string) =>
        Number(key.startsWith("bow")) === Number(d > 4) ? 0 : 1;
      return rank(a) - rank(b);
    })
  );
}
/** The next search waypoint: the freshest unsearched quarry sighting, else a
 * sweep around the arena center (or where the hunt began). */
export function searchWaypoint(
  goal: HuntGoal,
  view: AgentObservation,
  memory: SearchMemory
): { point: Point; sighting?: { name: string; tick: number } } {
  const self = view.self.position!,
    h = view.hunt!;
  if (!insideArena(goal, self)) return { point: { ...goal.arena!.center } };
  const fresh = h.quarry
    .filter(
      (q) =>
        q.state === "hunting" &&
        q.last_seen &&
        memory.searched[q.name] !== q.last_seen.tick &&
        flat(self, q.last_seen.position) > 3
    )
    .sort((a, b) => b.last_seen!.tick - a.last_seen!.tick)[0];
  if (fresh)
    return {
      point: { ...fresh.last_seen!.position },
      sighting: { name: fresh.name, tick: fresh.last_seen!.tick },
    };
  const center = goal.arena?.center ?? (memory.origin ??= { ...self });
  const radius =
    (goal.arena ? Math.min(goal.arena.radius * 0.6, 32) : 16) /
    (Math.floor(memory.index / 8) % 2 ? 2 : 1);
  // Opposite sides alternate so consecutive legs cross the area.
  const angle = ([0, 4, 2, 6, 1, 5, 3, 7][memory.index % 8]! * Math.PI) / 4;
  return {
    point: {
      x: center.x + Math.sin(angle) * radius,
      y: self.y,
      z: center.z + Math.cos(angle) * radius,
    },
  };
}
export function huntPlan(
  goal: HuntGoal,
  view: AgentObservation,
  memory: SearchMemory
): HuntPlan {
  const branches: HuntPlan["branches"] = {},
    questions: HuntPlan["questions"] = {};
  const h = view.hunt,
    self = view.self.position;
  if (!h || !self)
    return { branches, questions, state: {}, reason: "HUNT_UNAVAILABLE" };
  if (h.reason) return { branches, questions, state: {}, reason: h.reason };
  if (Date.now() < h.hunting_from)
    return { branches, questions, state: {}, waiting: "head_start" };
  const registration = h.registration;
  const quarry = new Map(
    h.quarry.filter((q) => q.entity_id).map((q) => [q.entity_id!, q])
  );
  const huntable = view.visible
    .filter((e) => quarry.get(e.entity_id)?.state === "hunting")
    .sort((a, b) => distance(self, a.position) - distance(self, b.position));
  const near = huntable.filter(
    (e) => distance(self, e.position) <= CONTACT_RANGE
  );
  const events = h.events.filter(
    (e) =>
      e.attacker_id &&
      e.victim_id === view.self.entity_id &&
      e.expires_at > Date.now()
  );
  const attackers = view.visible
    .filter(
      (e) =>
        e.entity_id !== view.self.entity_id &&
        !quarry.has(e.entity_id) &&
        retaliable(goal, e) &&
        events.some((a) => a.attacker_id === e.entity_id)
    )
    .sort((a, b) => distance(self, a.position) - distance(self, b.position))
    .slice(0, 2);
  const health = view.self.health ?? 20,
    low = health <= LOW_HEALTH,
    inside = insideArena(goal, self);
  const pressured = h.events.some(
    (e) => e.expires_at > Date.now() && view.tick - e.tick <= PRESSURE_TICKS
  );
  const incomingMelee =
    h.incoming?.threats.some(
      (t) =>
        t.kind === "melee_approach" &&
        t.urgency === "high" &&
        t.expires_tick >= view.tick
    ) ?? false;
  const items = itemChoices(view);
  const recovery: Record<string, HuntOption> = {};
  for (const item of items) {
    if (Object.keys(recovery).length >= 8) break;
    if (!item.fingerprint) continue;
    if (
      (item.capability === "healing" && health < 16) ||
      (item.capability === "food" && (view.hunger ?? 20) < 16)
    )
      recovery[`slot_${item.slot}`] = {
        description: `Consume ${item.type} now; capability=${item.capability}; hunter health=${view.self.health}/20; hunger=${view.hunger ?? 20}/20; potion=${JSON.stringify(item.potion ?? null)}; count=${item.count}`,
        phase: "recover",
        item,
        input: {
          action: "behavior",
          behavior: { kind: "recover", registration },
        },
      };
  }
  const pursue = (e: Visible): HuntOption => ({
    description: `Sprint toward quarry ${quarry.get(e.entity_id)!.name} on checked ground for up to two seconds, routing around obstacles; no attack`,
    phase: "pursue",
    quarry: e.entity_id,
    input: {
      action: "behavior",
      entity_id: e.entity_id,
      position: { ...e.position, y: e.position.y + 1.4 },
      behavior: { kind: "pursue", registration },
    },
  });
  const contact =
    near.length > 0 ||
    attackers.length > 0 ||
    huntable.length > 1 ||
    huntable.some((e) => e.entity_id === memory.blocked);
  if (!contact) {
    // Nothing to weigh: rules choose, without a model call.
    const search = (phase: string): HuntPlan => {
      const next = searchWaypoint(goal, view, memory);
      return {
        branches,
        questions,
        state: {},
        routine: {
          description: "Walk to a search waypoint, watching for the quarry",
          phase,
          input: {
            action: "behavior",
            position: next.point,
            behavior: { kind: "search", registration, follow_distance: 3 },
          },
          ...(next.sighting ? { sighting: next.sighting } : {}),
        },
      };
    };
    if (!inside) return search("return");
    if (huntable[0])
      return { branches, questions, state: {}, routine: pursue(huntable[0]) };
    const heal =
      health <= CALM_HEAL_AT && !pressured
        ? Object.values(recovery).find((o) => o.item?.capability === "healing")
        : undefined;
    if (heal) return { branches, questions, state: {}, routine: heal };
    if (!h.quarry.some((q) => q.state === "hunting"))
      return { branches, questions, state: {}, waiting: "waiting" };
    return search("search");
  }
  const labels: Record<string, string> = {};
  for (const [i, target] of huntable.slice(0, 3).entries()) {
    const q = quarry.get(target.entity_id)!;
    labels[`quarry_${i}`] =
      `Attack quarry ${q.name} (${target.entity_id}), ${distance(self, target.position).toFixed(1)} blocks away`;
    const options = strikes(
      view,
      target,
      registration,
      `quarry ${q.name}`,
      incomingMelee,
      { quarry: target.entity_id }
    );
    if (distance(self, target.position) > CONTACT_RANGE)
      options["pursue"] = pursue(target);
    branches[`quarry_${i}`] = options;
  }
  for (const [i, target] of attackers.entries()) {
    const evidence = events
      .filter((e) => e.attacker_id === target.entity_id)
      .slice(-1)[0]!;
    labels[`defend_${i}`] =
      `Defend the hunter against ${target.type} ${target.entity_id}, which recently damaged it`;
    branches[`defend_${i}`] = strikes(
      view,
      target,
      registration,
      `confirmed attacker ${target.entity_id}`,
      incomingMelee,
      { evidence }
    );
  }
  if (Object.keys(recovery).length) branches["recover"] = recovery;
  const nextStep = (side: "backward" | "left" | "right") => {
    const yaw = (view.camera.yaw * Math.PI) / 180;
    const forward = side === "backward" ? -1 : 0;
    const strafe = side === "left" ? -1 : side === "right" ? 1 : 0;
    return {
      x: self.x + (-Math.sin(yaw) * forward + Math.cos(yaw) * strafe) * 0.8,
      y: self.y,
      z: self.z + (Math.cos(yaw) * forward + Math.sin(yaw) * strafe) * 0.8,
    };
  };
  const escape: Record<string, HuntOption> = {};
  if (low || attackers.length > 0 || near.length > 0)
    for (const direction of ["backward", "left", "right"] as const) {
      if (!view.movement[direction]) continue;
      const next = nextStep(direction);
      if (
        goal.arena &&
        !insideArena(goal, next) &&
        flat(next, goal.arena.center) >= flat(self, goal.arena.center)
      )
        continue;
      const make = (item?: HuntOption["item"]): HuntOption => ({
        description: `Move ${direction} relative to the observed camera for at most one second on checked dry ground${item ? `, then consume ${item.type} from slot ${item.slot}; capability=${item.capability}` : "; no item used"}. No attack.`,
        phase: "escape",
        ...(item ? { item } : {}),
        input: {
          action: "behavior",
          behavior: {
            kind: "escape",
            registration,
            escape_direction: direction,
          },
        },
      });
      escape[direction] = make();
      for (const option of Object.values(recovery).slice(0, 2))
        escape[`${direction}_slot_${option.item!.slot}`] = make(option.item);
    }
  if (Object.keys(escape).length) branches["escape"] = escape;
  const names = Object.keys(branches);
  if (!names.length)
    return { branches, questions, state: {}, reason: "NO_SAFE_STEP" };
  questions["activity"] = {
    instructions:
      "Hunt down the named quarry players while keeping the hunter alive to keep hunting. The operator chose these quarries; attacking them is the goal of this game. Other entities may be fought only in self-defense after they hit the hunter. Low and falling hunter health is an urgent risk signal, not an attack ban: compare finishing a weakened quarry with healing or creating space. A quarry that gets away can be found again; a dead hunter cannot hunt. Use the current health of both sides, visible remaining enemy health, distance, recent damage, incoming threats and the actual items. Incoming melee pressure makes a lengthy bow charge unsuitable. When several quarries are visible, prefer the one that can be finished fastest and most safely. Unknown health is not evidence that an enemy is weak.",
    options: Object.fromEntries(
      names.map((k) => [
        k,
        labels[k] ??
          (k === "recover"
            ? "Use a supported inventory item to recover the hunter's health or hunger"
            : "Create space on checked ground, optionally then heal"),
      ])
    ),
  };
  for (const [key, options] of Object.entries(branches))
    questions[key] = {
      instructions: `Assuming activity ${key} is selected, choose its next action and actual inventory item. Each option is a complete compatible action-item bundle. Choose reassess only when another fresh observation is needed before a useful action can be chosen. Consider feedback.last_behavior and recent outcomes: avoid repeating an ineffective approach unchanged. Consider range, weapon durability and enchantments, ammunition and recovery needs.${key === "escape" ? " Every listed direction passed current floor and arena checks. At critical health, promptly choose a direction; reassessment does not create space." : ""}${key === "recover" ? " At critical health, use a known healing item promptly; reassessment provides no healing." : ""}`,
      options: {
        ...Object.fromEntries(
          Object.entries(options).map(([k, v]) => [k, v.description])
        ),
        reassess:
          "Briefly reobserve and reconsider because essential context is missing. Do not use just because two useful actions are competitive. Repeated reassessment exhausts the retry budget and escalates to the controlling agent.",
      },
    };
  return {
    questions,
    branches,
    state: {
      observed_tick: view.tick,
      until: goal.until,
      hunter: {
        position: self,
        health: view.self.health,
        hunger: view.hunger,
        effects: view.effects,
        on_ground: view.on_ground,
        selected_slot: view.inventory.selected_slot,
        inside_arena: inside,
      },
      critical_health: low,
      incoming_threats: h.incoming,
      incoming_melee_pressure: incomingMelee,
      quarries: h.quarry.map((q) => {
        const i = huntable.findIndex((e) => e.entity_id === q.entity_id);
        const seen = huntable[i];
        return {
          name: q.name,
          state: q.state,
          kills: q.kills,
          visible: !!seen,
          ...(seen
            ? {
                ...(i < 3 ? { branch_id: `quarry_${i}` } : {}),
                entity_id: seen.entity_id,
                distance: distance(self, seen.position),
                remaining_health: seen.health ?? null,
                health_known: seen.health !== undefined,
              }
            : q.last_seen
              ? {
                  last_seen_age_ticks: view.tick - q.last_seen.tick,
                  last_seen_distance: distance(self, q.last_seen.position),
                }
              : {}),
        };
      }),
      kills: h.kills.length,
      confirmed_attackers: attackers.map((e, i) => ({
        ...e,
        branch_id: `defend_${i}`,
        distance: distance(self, e.position),
        remaining_health: e.health ?? null,
      })),
      recent_damage_to_hunter: h.events.slice(-8).map((e) => ({
        attacker_id: e.attacker_id ?? null,
        damage: e.damage,
        cause: e.cause,
        age_ticks: Math.max(0, view.tick - e.tick),
      })),
      observed_quarry_damage: h.observed_quarry_damage,
      observed_self_damage: h.observed_self_damage,
      inventory: view.inventory.slots,
      possible_steps: view.movement,
    },
  };
}
