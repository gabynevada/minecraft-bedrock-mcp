import { z } from "zod";
import type {
  AgentInput,
  AgentObservation,
  CombatEvidence,
  ObservedItem,
} from "../agent/protocol.js";
import type { ChoiceQuestion, DecisionBatch } from "./jev.js";
import { refreshOption, resolveOption } from "./tactical.js";
export const protectGoalSchema = z
  .object({
    type: z.literal("protect"),
    player: z.string().min(1).max(128).optional(),
    player_entity_id: z.string().min(1).max(128).optional(),
    follow_distance: z.number().min(2).max(8).default(3),
    max_chase_distance: z.number().min(2).max(32).default(20),
    aggression_ttl_ms: z
      .number()
      .int()
      .min(1000)
      .max(300000)
      .default(30000)
      .describe(
        "How long an attacker stays confirmed after its last hit or sighting, so a hit-and-run attacker is still recognized when it returns."
      ),
    lost_contact_timeout_ms: z
      .number()
      .int()
      .min(1000)
      .max(10000)
      .default(5000),
    defensive_movement: z
      .boolean()
      .default(false)
      .describe(
        "Experimental: let Jev pre-arm threat-triggered evasive movement and counterattacks. Forecasts are estimates; retaliation still requires damage evidence."
      ),
    allow_player_retaliation: z
      .boolean()
      .default(true)
      .describe(
        "Fight back against a player seen or noticed hitting the ward or guardian. The ward and other guardians of the same ward are never targets."
      ),
    engage_hostiles: z
      .boolean()
      .default(false)
      .describe(
        "Treat witnessed hostile monster-family mobs near the ward as confirmed attackers before they strike. Neutral, named and player entities never qualify."
      ),
    hostile_radius: z.number().min(3).max(16).default(8),
    calm_check_ms: z
      .number()
      .int()
      .min(0)
      .max(300000)
      .default(15000)
      .describe(
        "While nothing is happening, rules choose each action; Jev is consulted at most this often. 0 never consults Jev when calm."
      ),
    persistent: z
      .boolean()
      .default(false)
      .describe(
        "Keep guarding until the goal limit: rejoin, respawn, resupply and return beside the ward instead of escalating."
      ),
    navigation: z
      .object({
        recovery: z.enum(["walk_then_teleport", "never"]),
      })
      .strict()
      .optional(),
    resupply: z
      .object({ x: z.number().int(), y: z.number().int(), z: z.number().int() })
      .strict()
      .optional()
      .describe(
        "Persistent only: chest to restock from after joining or respawning"
      ),
  })
  .strict()
  .refine(
    (g) => Number(!!g.player) + Number(!!g.player_entity_id) === 1,
    "Exactly one player selector required"
  )
  .refine(
    (g) => g.max_chase_distance >= g.follow_distance,
    "Chase leash must cover escort distance"
  )
  .refine(
    (g) => !g.resupply || g.persistent,
    "resupply requires persistent protection"
  )
  .refine(
    (g) => g.navigation?.recovery !== "walk_then_teleport" || g.persistent,
    "teleport recovery requires persistent protection"
  );
export type ProtectGoal = z.infer<typeof protectGoalSchema>;
export interface ProtectOption {
  description: string;
  input?: AgentInput;
  item?: ObservedItem;
  evidence?: CombatEvidence;
  phase: string;
}
export interface ProtectPlan {
  questions: Record<string, ChoiceQuestion>;
  branches: Record<string, Record<string, ProtectOption>>;
  state: unknown;
  reason?: string;
  /** Set when nothing is happening: the rule-based choice, made without a
   * model call. null means keep watching. */
  routine?: ProtectOption | null;
}
export const distance = (
  a: { x: number; y: number; z: number },
  b: { x: number; y: number; z: number }
) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
/** Native evidence for a witnessed hostile mob near the ward (engage_hostiles). */
const HOSTILE_APPROACH = "hostile_approach";
function attackerOption(
  target: AgentObservation["visible"][number],
  events: CombatEvidence[]
): string {
  const own = events.filter((e) => e.attacker_id === target.entity_id);
  return own.every((e) => e.cause === HOSTILE_APPROACH)
    ? `Defend against hostile ${target.type} ${target.entity_id}; it is approaching the protected player and has not attacked yet (engage_hostiles). Creepers are safer at range.`
    : `Defend against confirmed attacker ${target.entity_id}; it recently damaged the protected player or protector`;
}
/** Matches the native guarded bow range. */
const BOW_RANGE = 24;
/** An attacker this far above the protector is treated as flying. */
const FLYING_HEIGHT = 2;
/** Calm resumes this long after the last hit or sighting (10 s), however
 * long attackers stay confirmed. */
const CALM_AFTER_TICKS = 200;
/** Outside combat, drink a healing potion only at or below this health. */
const CALM_HEAL_AT = 10;
/** Matches native strike reach: attackers this close may be fought anywhere. */
const STRIKE_REACH = 4;
/** A ward witnessed this recently (5 s, matching the native ward memory)
 * still counts as seen: a guardian facing an attacker glances back often. */
const WARD_MEMORY_TICKS = 100;
function bearing(
  view: AgentObservation,
  point: { x: number; y: number; z: number }
): number {
  const eye = view.camera.eye;
  const degrees =
    (Math.atan2(-(point.x - eye.x), point.z - eye.z) * 180) / Math.PI -
    view.camera.yaw;
  return ((((degrees + 180) % 360) + 360) % 360) - 180;
}
/** Equivalent stacks are interchangeable; avoid asking the model to pick arbitrary slots. */
export function itemChoices(view: AgentObservation): ObservedItem[] {
  const seen = new Set<string>();
  return [...view.inventory.slots]
    .sort(
      (a, b) =>
        Number(b.slot === view.inventory.selected_slot) -
          Number(a.slot === view.inventory.selected_slot) || a.slot - b.slot
    )
    .filter((item) => {
      const key = JSON.stringify({
        type: item.type,
        capability: item.capability,
        durability: item.durability,
        enchantments: item.enchantments,
        potion: item.potion,
      });
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
/** No other visible entity stands in the firing lane to target. */
export function clearShot(
  view: AgentObservation,
  target: AgentObservation["visible"][number]
): boolean {
  const eye = view.camera.eye,
    end = { ...target.position, y: target.position.y + 1.4 },
    d = { x: end.x - eye.x, y: end.y - eye.y, z: end.z - eye.z },
    length = d.x * d.x + d.y * d.y + d.z * d.z;
  return !view.visible.some((e) => {
    if (e.entity_id === target.entity_id) return false;
    const delta = {
      x: e.position.x - eye.x,
      y: e.position.y + 1.2 - eye.y,
      z: e.position.z - eye.z,
    };
    const t = (delta.x * d.x + delta.y * d.y + delta.z * d.z) / length;
    return (
      t > 0 &&
      t < 1 &&
      Math.hypot(delta.x - t * d.x, delta.y - t * d.y, delta.z - t * d.z) < 0.8
    );
  });
}
export function protectPlan(
  goal: ProtectGoal,
  view: AgentObservation
): ProtectPlan {
  const branches: ProtectPlan["branches"] = {},
    questions: ProtectPlan["questions"] = {};
  const p = view.protection,
    self = view.self.position;
  if (!p || !self)
    return { branches, questions, state: {}, reason: "PROTECTION_UNAVAILABLE" };
  if (p.reason) return { branches, questions, state: {}, reason: p.reason };
  const seen = view.visible.find((e) => e.entity_id === p.player_entity_id);
  // Facing an attacker turns the ward out of view between glances. A ward
  // witnessed moments ago still counts as seen, at its last position.
  const remembered =
    !seen &&
    p.tracking &&
    view.tick - p.tracking.last_seen_tick <= WARD_MEMORY_TICKS
      ? {
          entity_id: p.player_entity_id,
          type: "player",
          name: p.player_name,
          position: { ...p.tracking.last_seen_position },
          distance: distance(view.camera.eye, p.tracking.last_seen_position),
          bearing: bearing(view, p.tracking.last_seen_position),
        }
      : undefined;
  const victim = seen ?? remembered;
  if (!victim)
    return { branches, questions, state: {}, reason: "TARGET_NOT_VISIBLE" };
  const separation = distance(self, victim.position);
  const nextStep = (side: "forward" | "backward" | "left" | "right") => {
    const yaw = (view.camera.yaw * Math.PI) / 180;
    const forward = side === "forward" ? 1 : side === "backward" ? -1 : 0;
    const strafe = side === "left" ? -1 : side === "right" ? 1 : 0;
    return {
      x: self.x + (-Math.sin(yaw) * forward + Math.cos(yaw) * strafe) * 0.8,
      y: self.y,
      z: self.z + (Math.cos(yaw) * forward + Math.sin(yaw) * strafe) * 0.8,
    };
  };
  // Voluntary steps stay inside the leash, or at least never move further out.
  const withinLeash = (side: "forward" | "backward" | "left" | "right") => {
    const next = distance(nextStep(side), victim.position);
    return next <= goal.max_chase_distance || next < separation - 0.01;
  };
  const incomingMelee =
    p.incoming?.threats.some(
      (t) =>
        t.threatened_actor === "guardian" &&
        t.kind === "melee_approach" &&
        t.urgency === "high" &&
        t.expires_tick >= view.tick
    ) ?? false;
  const recovery: Record<string, ProtectOption> = {};
  const items = itemChoices(view);
  for (const item of items) {
    if (Object.keys(recovery).length >= 8) break;
    if (!item.fingerprint) continue;
    if (
      (item.capability === "healing" && (view.self.health ?? 20) < 16) ||
      (item.capability === "food" && (view.hunger ?? 20) < 16)
    )
      recovery[`slot_${item.slot}`] = {
        description: `Consume ${item.type} now; capability=${item.capability}; protector health=${view.self.health}/20; hunger=${view.hunger ?? 20}/20; potion=${JSON.stringify(item.potion ?? null)}; count=${item.count}. A successful previous consumption does not prevent using another available item when recovery is still needed.`,
        phase: "recover",
        item,
        input: {
          action: "behavior",
          behavior: { kind: "recover", registration: p.registration },
        },
      };
  }
  if (Object.keys(recovery).length) branches["recover"] = recovery;
  const low = (view.self.health ?? 20) <= 6;
  const validEvents = p.events.filter(
    (e) =>
      e.attacker_id &&
      (e.victim_id === p.player_entity_id ||
        e.victim_id === view.self.entity_id) &&
      e.expires_at > Date.now()
  );
  const attackers = view.visible
    .filter(
      (e) =>
        e.entity_id !== victim.entity_id &&
        e.entity_id !== view.self.entity_id &&
        (goal.allow_player_retaliation || e.type !== "player") &&
        validEvents.some((a) => a.attacker_id === e.entity_id)
    )
    .sort(
      (a, b) =>
        distance(a.position, victim.position) -
        distance(b.position, victim.position)
    );
  // The leash limits pursuit, not self-defense: beyond it, only attackers
  // already within strike reach can be fought.
  const inLeash = separation <= goal.max_chase_distance;
  const enemies = attackers
    .filter((e) => inLeash || distance(self, e.position) <= STRIKE_REACH)
    .slice(0, 3);
  for (const [i, target] of enemies.entries()) {
    const event = validEvents
      .filter((e) => e.attacker_id === target.entity_id)
      .slice(-1)[0]!;
    const choices: Record<string, ProtectOption> = {};
    const d = distance(self, target.position),
      flying = target.position.y > self.y + FLYING_HEIGHT;
    for (const item of items
      .filter((s) => s.capability === "melee" && s.fingerprint)
      .slice(0, 6))
      choices[`melee_${item.slot}`] = {
        description: `Equip ${item.type}, ${flying ? "hold position facing the flying attacker with any shield raised and strike as it swoops into reach" : "safely approach, track and strike the confirmed attacker"} for at most 3.5 seconds; durability=${item.durability}; enchantments=${JSON.stringify(item.enchantments ?? [])}`,
        phase: "engage",
        item,
        evidence: event,
        input: {
          action: "behavior",
          entity_id: target.entity_id,
          position: { ...target.position, y: target.position.y + 1.4 },
          behavior: {
            kind: "engage",
            style: "melee",
            registration: p.registration,
          },
        },
      };
    if (!Object.keys(choices).length)
      choices["unarmed"] = {
        description:
          "Select an empty hand, safely approach and strike the confirmed attacker",
        phase: "engage",
        evidence: event,
        input: {
          action: "behavior",
          entity_id: target.entity_id,
          position: { ...target.position, y: target.position.y + 1.4 },
          behavior: {
            kind: "engage",
            style: "melee",
            registration: p.registration,
          },
        },
      };
    // Every option remains one item + one bounded native maneuver. Ground
    // affordances are camera-relative; the executor rechecks after aiming.
    if (goal.defensive_movement && d <= 6) {
      for (const [key, option] of Object.entries(choices)) {
        for (const side of ["left", "right", "backward"] as const) {
          if (
            !withinLeash(side) ||
            (view.on_ground !== false && !view.movement[side])
          )
            continue;
          choices[
            `${key}_${side === "backward" ? "backstep" : `sidestep_${side}`}`
          ] = {
            ...option,
            description: `${option.description}. Pre-arm ${side} movement relative to the current view ONLY if a fresh high-urgency threat is predicted toward the guardian. At most four ticks per burst and one burst per second, then resume guarded combat. Airborne knockback waits for landing before movement. Every step rechecks floor and ward leash. Threat estimates are not guaranteed hits; commanded movement is not a confirmed dodge.`,
            input: {
              ...option.input!,
              behavior: {
                ...option.input!.behavior!,
                maneuver: side === "backward" ? "backstep" : `sidestep_${side}`,
              },
            },
          };
        }
      }
    }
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
          description: `Equip ${item.type}, track, aim, charge and release one guarded shot; impact is not guaranteed; distance=${d.toFixed(1)}; clear firing lane now=${clearShot(view, target)}; if obstructed, first sidestep on safe ground and never release through another entity; durability=${item.durability}`,
          phase: "engage",
          item,
          evidence: event,
          input: {
            action: "behavior",
            entity_id: target.entity_id,
            position: { ...target.position, y: target.position.y + 1.4 },
            behavior: {
              kind: "engage",
              style: "bow",
              registration: p.registration,
            },
          },
        };
    if (Object.keys(choices).length)
      branches[`attacker_${i}`] = Object.fromEntries(
        Object.entries(choices).sort(([a], [b]) => {
          const rank = (key: string) =>
            d > 4
              ? key.startsWith("bow")
                ? 0
                : 1
              : key.startsWith("bow")
                ? 1
                : 0;
          return rank(a) - rank(b);
        })
      );
  }
  const escape: Record<string, ProtectOption> = {};
  if (low || attackers.length > 0) {
    for (const direction of ["backward", "left", "right"] as const) {
      if (!view.movement[direction]) continue;
      if (!withinLeash(direction)) continue;
      const make = (item?: ObservedItem): ProtectOption => ({
        description: `Move ${direction} relative to the observed camera for at most one second on checked dry ground within the protection leash${item ? `, then consume ${item.type} from slot ${item.slot}; capability=${item.capability}` : "; no item used"}. No attack. Movement stops if the route becomes unsafe.`,
        phase: "escape",
        ...(item ? { item } : {}),
        input: {
          action: "behavior",
          behavior: {
            kind: "escape",
            registration: p.registration,
            escape_direction: direction,
          },
        },
      });
      escape[direction] = make();
      for (const option of Object.values(recovery).slice(0, 2))
        escape[`${direction}_slot_${option.item!.slot}`] = make(option.item);
    }
  }
  if (Object.keys(escape).length) branches["escape"] = escape;
  const escort =
    distance(self, victim.position) > goal.follow_distance
      ? {
          follow: {
            description:
              "Track the visible protected player and approach on verified dry ground for at most one second",
            phase: "escort",
            input: {
              action: "behavior" as const,
              behavior: {
                kind: "escort" as const,
                registration: p.registration,
                follow_distance: goal.follow_distance,
              },
            },
          },
        }
      : {
          watch: {
            description: "Remain close and watch the protected player",
            phase: "watch",
          },
        };
  const needsRegroup =
    separation > goal.follow_distance &&
    (validEvents.length > 0 || separation > goal.max_chase_distance);
  const safeReturn = (["forward", "backward", "left", "right"] as const).some(
    (side) =>
      view.movement[side] &&
      distance(nextStep(side), victim.position) < separation - 0.01 &&
      (withinLeash(side) || separation > goal.max_chase_distance)
  );
  if (needsRegroup) {
    if (safeReturn)
      branches["regroup"] = {
        approach: {
          description:
            "Return toward the currently visible protected player for at most one second on checked ground. Every step must reduce separation; this may re-enter an exceeded leash but never authorizes attacking outside it. Choose this when restoring position helps more than an available counterattack; a weakened close attacker may be faster to eliminate first.",
          phase: "regroup",
          input: {
            action: "behavior",
            behavior: {
              kind: "regroup",
              registration: p.registration,
              follow_distance: goal.follow_distance,
            },
          },
        },
      };
  } else if (Object.keys(escort).length) branches["escort"] = escort;
  if (goal.defensive_movement && p.incoming) {
    const guarding: Record<string, ProtectOption> = {};
    for (const side of ["left", "right", "backward"] as const) {
      if (!view.movement[side] || !withinLeash(side)) continue;
      guarding[side] = {
        phase: "watch",
        description: `Remain stationary and watch the ward for up to 3.5 seconds. Pre-arm a ${side} response for a FUTURE threat; a current threat is NOT required to choose this watch action. Move only when a fresh high-urgency threat targets the guardian, for at most four ticks; no attack or item use. Check ground and ward leash at every step.`,
        input: {
          action: "behavior",
          behavior: {
            kind: "guard",
            registration: p.registration,
            maneuver: side === "backward" ? "backstep" : `sidestep_${side}`,
          },
        },
      };
    }
    if (Object.keys(guarding).length) {
      // A quiet watch becomes an armed watch, without inventing aggression.
      if (branches["escort"]?.["watch"]) branches["escort"] = guarding;
      if (
        p.incoming?.threats.some(
          (t) =>
            t.threatened_actor === "guardian" && t.expires_tick >= view.tick
        )
      )
        branches["defend"] = guarding;
    }
  }
  // Nothing is happening: no recent damage or sighting of any kind, attributed
  // or not, and no incoming threat. The choice is routine and needs no model
  // call: regroup outside the leash, heal only when badly hurt, follow when
  // the ward walks off, else watch.
  const calm =
    !p.events.some(
      (e) => e.expires_at > Date.now() && view.tick - e.tick <= CALM_AFTER_TICKS
    ) && !p.incoming?.threats.some((t) => t.expires_tick >= view.tick);
  const routine = calm
    ? (branches["regroup"]?.["approach"] ??
      ((view.self.health ?? 20) <= CALM_HEAL_AT
        ? Object.values(recovery).find((o) => o.item?.capability === "healing")
        : undefined) ??
      (escort as Record<string, ProtectOption>)["follow"] ??
      null)
    : undefined;
  if (
    low &&
    !calm &&
    !Object.keys(recovery).length &&
    !Object.keys(escape).length &&
    !branches["regroup"] &&
    !branches["defend"] &&
    !Object.keys(branches).some((k) => k.startsWith("attacker"))
  )
    return { branches, questions, state: {}, reason: "PROTECTOR_HEALTH_LOW" };
  const branchNames = Object.keys(branches);
  if (!branchNames.length)
    return { branches, questions, state: {}, reason: "NO_SAFE_STEP" };
  // Present urgent permitted activities first; only Jev selects among them.
  const ordered = low
    ? branchNames
    : branchNames.sort(
        (a, b) =>
          (a.startsWith("attacker") ? 0 : a === "recover" ? 1 : 2) -
          (b.startsWith("attacker") ? 0 : b === "recover" ? 1 : 2)
      );
  const required =
    low || ordered.some((k) => k.startsWith("attacker"))
      ? ordered.filter(
          (k) =>
            k.startsWith("attacker") ||
            k === "recover" ||
            k === "escape" ||
            k === "defend" ||
            k === "regroup"
        )
      : ordered;
  questions["activity"] = {
    instructions:
      "Keep the player safe while keeping the protector alive to continue protecting. Code excludes idle watching when a confirmed attacker requires a response or the protector's health is critical. Jev can select escape or escape-and-heal when space is needed, especially under sustained incoming damage. Prefer a direction away from observed attackers without abandoning the protected player. Otherwise recovery is optional: escort/watch or recover. Low and falling protector health is an urgent risk signal, not an attack prohibition. At critical health, compare the time and exposure of healing or evading with finishing a confirmed attacker; choose the action most likely to keep both actors alive. A close weakened attacker may be safer to finish, especially when withdrawal would expose the ward. Do not assume an attack will kill, that a potion can be consumed before the next hit, or that retreat is safe. Use current health of both actors, visible enemy health, recent damage, incoming threats and actual available items. Use estimated incoming_threats to decide whether to pre-arm evasive movement. A threat toward the guardian can justify movement without retaliation. A threat toward the ward is not a reason to dodge on its behalf. Use recent measured outcomes to avoid repeatedly blocked maneuvers; steps alone do not prove an attack was dodged. No visible attacker is not proof that combat has ended. unseen_confirmed_attackers says where out-of-view attackers were last seen. An approaching hostile mob has not attacked yet; stopping it before it reaches the ward is valid defense. Select the confirmed attacker most urgently endangering the protected player during combat. Offensive defense is valid: use visible remaining enemy health, distance to both actors, recent damage evidence and previous strike outcomes to decide whether finishing an attacker is faster and safer than regrouping. Regrouping is an alternative, not an automatic priority. Avoid repeated healing or evasive actions that leave an endangered ward exposed. The chase limit bounds pursuit, not self-defense: beyond it, attackers within strike reach may still be fought, but others require regrouping first; do not request impossible attacks or keep defending in place. Incoming melee pressure makes a lengthy bow charge unsuitable; choose a permitted melee, movement or recovery bundle. Unknown health or intent is not evidence that an enemy is weak or harmless.",
    options: Object.fromEntries(
      required.map((k) => [
        k,
        k.startsWith("attacker")
          ? attackerOption(enemies[Number(k.split("_")[1])]!, validEvents)
          : k === "regroup"
            ? "Restore proximity to the protected player; compare this with finishing a confirmed attacker first when combat is permitted"
            : k === "recover"
              ? "Use a supported inventory item to recover the protector's health or hunger"
              : k === "defend"
                ? "Respond to an estimated incoming threat with movement only; this never authorizes an attack"
                : k === "escape"
                  ? "Create space on checked ground, optionally then heal; keep the protected player within the leash"
                  : "Stay near and watch the protected player",
      ])
    ),
  };
  for (const [key, options] of Object.entries(branches))
    questions[key] = {
      instructions: `Assuming activity ${key} is selected, choose its next action and actual inventory item. Match this activity to branch_id in confirmed_attackers. Choose the most useful bounded response; two useful options need not have a single clearly superior answer. Choose reassess only when another fresh observation is needed before a useful action can be chosen. This requests a brief retry, not a strategy change. Consider feedback.last_behavior and observed changes since the previous decision; these are observed outcomes, not guaranteed attribution. Consider range, weapon durability/enchantments, ammunition and recovery needs. Each option is a complete compatible action-item bundle. Use incoming_threats to choose a pre-armed response. Favor backsteps for close melee danger and lateral movement for a projectile path when safe. An armed response waits until its condition is true; proximity alone is not a trigger. Threats toward the ward require protecting the ward; moving the guardian alone does not move the ward. Prefer direct melee if recent outcomes show sidestepping blocked or prevented useful strikes. This preference does not justify reassessment just because left and right are both useful. Consider recent action outcomes: avoid repeating an ineffective approach or attack unchanged. Recovery consumes time while the protected player remains exposed.${key === "escort" && Object.values(options).some((o) => o.input?.behavior?.kind === "guard") ? " This is a quiet watch, not an immediate dodge. Select a safe pre-armed watch direction now even when incoming_threats.threats is empty. Empty threats mean remain stationary while native sensing waits for a future threat, not missing context. No attack or item is required. Reassessing instead leaves the guardian unarmed; equally safe watch directions are all useful." : ""}${key === "regroup" ? " Every listed regroup action has a checked initial step that reduces separation. Choose approach when positional recovery is useful; repeated reassessment does not restore protection. This is bounded movement, not abandoning a weakened attacker automatically. Native code rechecks current visibility and each step." : ""}${key === "escape" ? " Every listed escape direction has passed current floor and leash checks; the executor checks them again during movement. At critical health, promptly choose a listed escape direction to create space, even if no healing item or currently visible attacker is available. Missing an item is not missing context for plain escape. Reassessment does not restore health or create space. Do not repeatedly reassess just because several safe directions are plausible. A completed landing wait means fresh ground options are now available." : ""}${key === "recover" ? " At critical health, use a known healing item promptly. A consumed potion with increased health is successful, even if incoming damage subsequently lowers health. Another available potion can help again; it is not repeating a failed action. Reassessment provides no healing or defense and is not a substitute for an offered escape action." : ""}`,
      options: {
        ...Object.fromEntries(
          Object.entries(options).map(([k, v]) => [k, v.description])
        ),
        reassess:
          "Briefly reobserve and reconsider because essential context is missing or current options seem ineffective. Do not use just because two useful actions are competitive. Repeated reassessment without an action exhausts the retry budget and escalates to the controlling agent.",
      },
    };
  return {
    questions,
    branches,
    ...(routine !== undefined ? { routine } : {}),
    state: {
      incoming_threats: p.incoming,
      observed_tick: view.tick,
      incoming_melee_pressure: incomingMelee,
      positioning: {
        separation,
        follow_distance: goal.follow_distance,
        chase_limit: goal.max_chase_distance,
        outside_chase_limit: separation > goal.max_chase_distance,
        regroup_available: !!branches["regroup"],
        combat_permitted: inLeash || enemies.length > 0,
        strike_reach: STRIKE_REACH,
      },
      critical_health: low,
      recovery_needed: Object.keys(recovery).length > 0,
      confirmed_attack_requires_response: attackers.length > 0,
      attackers_beyond_chase_limit: attackers
        .filter((e) => !enemies.includes(e))
        .map((e) => ({
          entity_id: e.entity_id,
          type: e.type,
          distance_from_protector: distance(self, e.position),
        })),
      protector_position: self,
      selected_slot: view.inventory.selected_slot,
      health: view.self.health,
      on_ground: view.on_ground,
      hunger: view.hunger,
      effects: view.effects,
      protected_player: {
        ...victim,
        visible: !!seen,
        ...(remembered
          ? { last_seen_age_ticks: view.tick - p.tracking!.last_seen_tick }
          : {}),
      },
      observed_damage: p.observed_damage,
      observed_self_damage: p.observed_self_damage ?? 0,
      confirmed_attackers: enemies.map((target, i) => ({
        ...target,
        branch_id: `attacker_${i}`,
        attacked: [
          ...new Set(
            validEvents
              .filter((e) => e.attacker_id === target.entity_id)
              .map((e) =>
                e.cause === HOSTILE_APPROACH
                  ? "approaching_protected_player"
                  : e.victim_id === view.self.entity_id
                    ? "protector"
                    : "protected_player"
              )
          ),
        ],
        distance_from_protector: distance(self, target.position),
        flying: target.position.y > self.y + FLYING_HEIGHT,
        distance_from_protected_player: distance(
          victim.position,
          target.position
        ),
        remaining_health: target.health ?? null,
        health_known: target.health !== undefined,
        recent_damage: validEvents
          .filter((e) => e.attacker_id === target.entity_id)
          .slice(-8)
          .map((e) => ({
            victim:
              e.cause === HOSTILE_APPROACH
                ? "none_yet"
                : e.victim_id === view.self.entity_id
                  ? "protector"
                  : "protected_player",
            damage: e.damage,
            cause: e.cause,
            age_ticks: Math.max(0, view.tick - e.tick),
          })),
        clear_firing_lane: clearShot(view, target),
      })),
      unseen_confirmed_attackers: (p.remembered_attackers ?? []).map((a) => ({
        ...a,
        distance_from_protector: distance(self, a.position),
      })),
      inventory: view.inventory.slots,
      possible_steps: view.movement,
    },
  };
}
/** Keep the chosen intent, but reject it if current eligibility has changed.
 * Branch indices can reorder between observations, so match target and item
 * identity rather than replaying the model's old branch index. */
export function refreshProtectOption(
  plan: ProtectPlan,
  selected: ProtectOption
): ProtectOption | undefined {
  return refreshOption(plan, selected);
}
export function resolveProtect(
  plan: ProtectPlan,
  batch: DecisionBatch
): ProtectOption {
  return resolveOption(plan, batch);
}
