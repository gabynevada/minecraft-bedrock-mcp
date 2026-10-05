import type { Entity } from "@minecraft/server";
import type { ActionGuard, Point, ThreatAssessment } from "./agent-protocol.js";
import { clearProtection, protectionAssignment } from "./agent-protection.js";
import { clearHunt, huntAssignment } from "./agent-hunt.js";

/** A native role assignment (guardian or hunter) that authorizes a character's
 * bounded behaviors. It is bound to one character and owner; every call
 * rechecks the current registration, ownership and expiry. */
export interface Assignment {
  readonly kind: "protect" | "hunt";
  /** Throws unless registration is current and owned. */
  checkActive(registration: string): void;
  /** Whether guard carries this registration's authority to strike. */
  grantsStrike(guard: ActionGuard | undefined, registration: string): boolean;
  /** Full authorization to strike target now; throws the reason it is not. */
  authorizeStrike(
    guard: ActionGuard | undefined,
    target: string | undefined
  ): void;
  /** Throws when a voluntary step to next would leave the assignment's
   * bounds. combat is the engagement's guard; regroup steps must close in. */
  checkStep(
    registration: string,
    next: Point,
    combat?: ActionGuard,
    regroup?: boolean
  ): void;
  /** Authorization failures an engagement recovers from by reacquiring sight. */
  isVisibilityFailure(reason: string): boolean;
  /** The assigned player (a hunter's nearest quarry), only while witnessed;
   * throws TARGET_NOT_VISIBLE. */
  target(registration: string): Entity;
  /** Whether an assigned player is currently witnessed (or, for a hunter,
   * heard nearby). */
  sighted(registration: string): boolean;
  /** Where an assigned player was last witnessed. */
  lastSeen(registration: string): {
    position: Point;
    head: Point;
    tracking: boolean;
    age_ticks: number;
  };
  /** Where a long fight should glance to keep its authorization fresh. */
  glance(guard: ActionGuard | undefined): Point | undefined;
  /** Per-tick memory upkeep; steer the camera only while the character is idle. */
  track(steer: boolean): void;
  threats(): ThreatAssessment;
  /** Whether a high-urgency hit or projectile is about to land. */
  imminentThreat(): boolean;
  /** Tick of the latest recorded hit or sighting, or -1. */
  latestEventTick(): number;
  /** Observed damage to other assigned players and to the character itself;
   * undefined once the assignment lapses. */
  observedDamage(): { others: number; self: number } | undefined;
  /** New witnessed damage to the ward from a different attacker; a wake hint only. */
  wardAttackerSince?(tick: number, currentTarget: string): string | undefined;
  /** Raise an offhand shield against an imminent threat, or lower it. */
  shieldReflex(lower?: boolean): boolean;
}
/** The character's current assignment, of whatever kind. */
export function assignmentFor(
  agent: string,
  owner: string
): Assignment | undefined {
  return protectionAssignment(agent, owner) ?? huntAssignment(agent, owner);
}
/** Full strike authorization for a guarded action outside a native behavior. */
export function authorizeStrike(
  agent: string,
  owner: string,
  guard: ActionGuard,
  target: string | undefined
) {
  const assignment = assignmentFor(agent, owner);
  if (!assignment) throw new Error("DEFENSE_NOT_AUTHORIZED");
  assignment.authorizeStrike(guard, target);
}
export function trackAssignment(agent: string, owner: string, steer: boolean) {
  assignmentFor(agent, owner)?.track(steer);
}
/** Revoke any assignment; with owner, only that controller's. */
export function clearAssignment(agent: string, owner?: string) {
  clearProtection(agent, owner);
  clearHunt(agent, owner);
}
