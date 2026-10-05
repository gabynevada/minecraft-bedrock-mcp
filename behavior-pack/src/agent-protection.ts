import { notifyAgentChange } from "./agent-events.js";
import { world, system, type Entity } from "@minecraft/server";
import type { SimulatedPlayer } from "@minecraft/server-gametest";
import type {
  CombatEvidence,
  ProtectionConfig,
  ProtectionView,
  ActionGuard,
  Point,
  ThreatAssessment,
  NavigationView,
} from "./agent-protocol.js";
import type { Assignment } from "./agent-assignment.js";
import { pointInSight } from "./entity-visual.js";
import { apart, hazardous } from "./agent-navigation.js";
import {
  witnessed,
  noticed,
  struckBy,
  hostile,
  onEntityHurt,
  joinedAt,
  lowerShield,
  holdsShield,
  newTrack,
  refreshTrack,
  searchGaze,
  estimateThreats,
  type Track,
} from "./agent-perception.js";
interface Registration {
  config: ProtectionConfig;
  owner: string;
  agent: string;
  player: SimulatedPlayer;
  valid: () => boolean;
  victim: string;
  name: string;
  events: CombatEvidence[];
  damage: number;
  selfDamage: number;
  incomplete: boolean;
  lastSeen: number;
  incoming?: ThreatAssessment;
  threatSignature?: string;
  /** The latest striker of the guardian: where the hit came from, then only witnessed motion. */
  focus?: { attacker: string; head: Point; tick: number; seen: boolean };
  /** Where each confirmed attacker was last witnessed. */
  memory: Map<string, { type: string; position: Point; tick: number }>;
  tracking: Track;
  trail: { position: Point; tick: number }[];
  separatedAt?: number;
}
const records = new Map<string, Registration>();
// Cooldown survives registration/session retries, but never stores target positions.
const rejoins = new Map<string, number>();
let subscribed = false,
  sequence = 0;
/** A ward that just joined gets this long for its chunks to load. */
const REJOIN_SETTLE_MS = 5000;
/** Within this range a visible ward is faced, never teleported to. */
const REJOIN_TURN_DISTANCE = 32;
/** Attackers this close may be fought regardless of the pursuit leash. */
const STRIKE_REACH = 4;
/** Turn toward a felt hit this long before the striker must be witnessed. */
const HIT_CUE_TICKS = 10;
/** Keep facing a witnessed striker this long after its latest hit. */
const STRIKER_FOCUS_TICKS = 60;
/** Defense may continue this long after the ward was last witnessed. */
const WARD_MEMORY_MS = 5000;
/** A fight glances back at the ward once it has been unseen this long. */
const WARD_GLANCE_MS = 2500;
/** Keep facing a known attacker this long after last seeing it (2 s). */
const ATTACKER_FOCUS_TICKS = 40;
const ATTACKER_FOCUS_RANGE = 16;
/** While facing an attacker, glance back at the ward this often, this long. */
const ATTACKER_GLANCE_EVERY_TICKS = 30;
const ATTACKER_GLANCE_TICKS = 4;
/** Report an out-of-view confirmed attacker for this long (30 s). */
const ATTACKER_MEMORY_TICKS = 600;
const HOSTILE_SCAN_TICKS = 5;
function active(r: Registration): boolean {
  return r.config.expires_at > Date.now() && r.valid() && r.player.isValid;
}
function record(r: Registration, evidence: Omit<CombatEvidence, "event_id">) {
  r.events = r.events.filter((e) => e.expires_at > Date.now());
  if (r.events.length >= 64) {
    r.events.shift();
    r.incomplete = true;
  }
  delete r.incoming;
  r.events.push({
    event_id: `combat-${evidence.tick}-${++sequence}`,
    ...evidence,
  });
  notifyAgentChange(
    r.agent,
    r.owner,
    evidence.damage > 0 ? "damage" : "threat"
  );
}
function subscribe() {
  if (subscribed) return;
  onEntityHurt((event) => {
    if (event.damage <= 0) return;
    for (const [key, r] of records) {
      if (!active(r)) {
        records.delete(key);
        continue;
      }
      const self = event.hurtEntity.id === r.player.id;
      if (!self && event.hurtEntity.id !== r.victim) continue;
      const wardSeen = !self && witnessed(r.player, event.hurtEntity);
      // A hit on the ward counts when seen, or when close enough to notice.
      if (!self && !wardSeen && !noticed(r.player, event.hurtEntity)) continue;
      if (wardSeen) r.lastSeen = Date.now();
      const source = event.damageSource.damagingEntity,
        cause = event.damageSource.cause;
      const seen = !!source && witnessed(r.player, source);
      const attacker =
        source &&
        ((["entityAttack", "projectile", "entityExplosion"].includes(cause) &&
          (seen || noticed(r.player, source))) ||
          // A hit from behind still identifies the striker that landed it.
          (self && cause === "entityAttack" && struckBy(r.player, source)))
          ? source.id
          : undefined;
      // Turn toward an attacker that was felt or noticed rather than seen.
      if (attacker && (self ? cause === "entityAttack" : !seen))
        r.focus = {
          attacker,
          head: { ...source!.getHeadLocation() },
          tick: system.currentTick,
          seen: false,
        };
      record(r, {
        tick: system.currentTick,
        expires_at: Date.now() + r.config.aggression_ttl_ms,
        victim_id: event.hurtEntity.id,
        ...(attacker ? { attacker_id: attacker } : {}),
        damage: event.damage,
        cause,
      });
      if (self) r.selfDamage += event.damage;
      else r.damage += event.damage;
    }
  });
  subscribed = true;
}
/** A standable block beside the ward with a clear view of it, behind the ward first. */
function spotNear(ward: Entity): Point | undefined {
  const dim = ward.dimension,
    base = ward.location,
    view = ward.getViewDirection();
  const behind = Math.atan2(-view.x, -view.z);
  for (let i = 0; i < 8; i++)
    for (const dy of [0, 1, -1]) {
      const angle =
        behind + (Math.ceil(i / 2) * (i % 2 ? 1 : -1) * Math.PI) / 4;
      const feet = {
        x: Math.floor(base.x + Math.sin(angle) * 2.5),
        y: Math.floor(base.y) + dy,
        z: Math.floor(base.z + Math.cos(angle) * 2.5),
      };
      try {
        const floor = dim.getBlock({ ...feet, y: feet.y - 1 });
        if (
          !floor?.isSolid ||
          floor.isLiquid ||
          hazardous(floor.typeId) ||
          !dim.getBlock(feet)?.isAir ||
          !dim.getBlock({ ...feet, y: feet.y + 1 })?.isAir
        )
          continue;
        const spot = { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 };
        if (
          pointInSight(
            dim,
            { ...spot, y: spot.y + 1.6 },
            ward.getHeadLocation()
          )
        )
          return spot;
      } catch {
        /* Unloaded blocks are not safe. */
      }
    }
  return undefined;
}
/** Recovery authorized by recoverEscort: appear at a checked landing spot. */
function rejoinWard(p: SimulatedPlayer, ward: Entity) {
  if ((ward.getComponent("minecraft:health")?.currentValue ?? 0) <= 0)
    throw new Error("TARGET_DEAD");
  const spot = spotNear(ward);
  if (!spot) throw new Error("REJOIN_NO_SAFE_SPOT");
  p.teleport(spot, {
    dimension: ward.dimension,
    facingLocation: ward.getHeadLocation(),
  });
  p.lookAtLocation(ward.getHeadLocation());
}
export function registerProtection(
  agent: string,
  owner: string,
  p: SimulatedPlayer,
  config: ProtectionConfig,
  valid: () => boolean
): ProtectionView {
  subscribe();
  for (const [key, r] of records) if (!active(r)) records.delete(key);
  if (records.size >= 64 && !records.has(agent))
    throw new Error("PROTECTION_CAPACITY");
  const wards = world
    .getAllPlayers()
    .filter(
      (e) =>
        e.id !== p.id &&
        (config.player_entity_id
          ? e.id === config.player_entity_id
          : e.name === config.player)
    );
  let target =
    wards.length === 1 && witnessed(p, wards[0]!) ? wards[0] : undefined;
  if (!target && config.rejoin) {
    if (wards.length !== 1) throw new Error("PROTECTED_PLAYER_OFFLINE");
    const ward = wards[0]!,
      head = ward.getHeadLocation(),
      eye = p.getHeadLocation();
    if (
      ward.dimension.id === p.dimension.id &&
      Math.hypot(head.x - eye.x, head.y - eye.y, head.z - eye.z) <=
        REJOIN_TURN_DISTANCE &&
      pointInSight(p.dimension, eye, head)
    )
      // Close and in plain view: turn to face the ward; escort walks from here.
      p.lookAtLocation(head);
    // Registration grants an assignment, never a teleport. A later authorized
    // escort intent must establish failure or sustained extreme separation.
    target = ward;
  }
  if (!target) throw new Error("PROTECTED_PLAYER_NOT_VISIBLE");
  const r: Registration = {
    config,
    owner,
    agent,
    player: p,
    valid,
    victim: target.id,
    name: target.name,
    events: [],
    damage: 0,
    selfDamage: 0,
    incomplete: false,
    lastSeen: witnessed(p, target) ? Date.now() : 0,
    memory: new Map(),
    tracking: witnessed(p, target)
      ? newTrack(target, system.currentTick)
      : {
          ...newTrack(p, -1000000),
          state: "searching",
        },
    trail: witnessed(p, target)
      ? [{ position: { ...target.location }, tick: system.currentTick }]
      : [],
  };
  records.set(agent, r);
  return protectionView(agent, owner)!;
}
/** Face the latest striker: first where its hit came from, then only while
 * witnessed. Returns the look target, or undefined to resume ward tracking. */
function strikerFocus(r: Registration, now: number): Point | undefined {
  const f = r.focus;
  if (!f) return undefined;
  const striker = world.getEntity(f.attacker);
  if (
    striker?.isValid &&
    now - f.tick <= STRIKER_FOCUS_TICKS &&
    witnessed(r.player, striker)
  ) {
    f.head = { ...striker.getHeadLocation() };
    f.seen = true;
    return f.head;
  }
  if (striker?.isValid && !f.seen && now - f.tick <= HIT_CUE_TICKS)
    return f.head;
  delete r.focus;
  return undefined;
}
/** Remember where each confirmed attacker was last witnessed. */
function rememberAttackers(r: Registration, now: number) {
  const ids = new Set(
    r.events
      .filter((e) => e.attacker_id && e.expires_at > Date.now())
      .map((e) => e.attacker_id!)
  );
  for (const id of r.memory.keys())
    if (!ids.has(id) || now - r.memory.get(id)!.tick > ATTACKER_MEMORY_TICKS)
      r.memory.delete(id);
  for (const id of ids) {
    const e = world.getEntity(id);
    if (e?.isValid && witnessed(r.player, e))
      r.memory.set(id, {
        type: e.typeId,
        position: { ...e.location },
        tick: now,
      });
  }
}
/** Opt-in preemption: a witnessed hostile mob near the ward is confirmed evidence. */
function senseHostiles(r: Registration, ward: Entity, now: number) {
  const radius = r.config.hostile_radius ?? 8,
    ttl = r.config.aggression_ttl_ms;
  for (const e of r.player.dimension.getEntities({
    location: ward.location,
    maxDistance: radius,
    families: ["monster"],
    closest: 16,
  })) {
    if (
      !hostile(e) ||
      r.events.some(
        (ev) => ev.attacker_id === e.id && ev.expires_at - Date.now() > ttl / 2
      ) ||
      !witnessed(r.player, e)
    )
      continue;
    record(r, {
      tick: now,
      expires_at: Date.now() + ttl,
      victim_id: r.victim,
      attacker_id: e.id,
      damage: 0,
      cause: "hostile_approach",
    });
  }
}
/** The nearest known attacker seen recently enough to keep facing, so a
 * shield covers it and a returning hit-and-run attacker is watched. */
function attackerFocus(r: Registration, now: number): Point | undefined {
  let best: { head: Point; d: number } | undefined;
  for (const [id, m] of r.memory) {
    if (
      id === r.victim ||
      now - m.tick > ATTACKER_FOCUS_TICKS ||
      (m.type === "minecraft:player" && !r.config.allow_player_retaliation)
    )
      continue;
    const e = world.getEntity(id);
    if (!e?.isValid) continue;
    const head = witnessed(r.player, e)
      ? e.getHeadLocation()
      : { ...m.position, y: m.position.y + 1.6 };
    const d = Math.hypot(
      head.x - r.player.location.x,
      head.y - r.player.location.y,
      head.z - r.player.location.z
    );
    if (d <= ATTACKER_FOCUS_RANGE && (!best || d < best.d)) best = { head, d };
  }
  return best?.head;
}
/** Refresh only witnessed motion. Camera work is owned by the idle native loop,
 * never an outstanding attack/use/turn. Hidden coordinates are used only by
 * witnessed() to test perception, never as a look target or motion estimate;
 * the one exception is turning toward where a felt hit came from. */
export function trackProtection(
  agent: string,
  owner: string,
  steer: boolean
): void {
  const r = records.get(agent);
  if (!r || r.owner !== owner) return;
  if (!active(r)) {
    records.delete(agent);
    return;
  }
  let target = world.getEntity(r.victim);
  if (!target?.isValid && r.config.rejoin) {
    target = world
      .getAllPlayers()
      .find((e) => e.name === r.name && e.id !== r.player.id);
    if (target) r.victim = target.id;
  }
  if (!target?.isValid || target.dimension.id !== r.player.dimension.id) return;
  const t = r.tracking,
    now = system.currentTick;
  rememberAttackers(r, now);
  if (steer) shieldReflex(agent, owner);
  if (r.config.engage_hostiles && now % HOSTILE_SCAN_TICKS === 0)
    senseHostiles(r, target, now);
  // Face a felt striker, else the nearest known attacker, glancing back at the
  // ward every so often; otherwise watch the ward.
  // Repeated fresh hits must not suppress every glance at the ward. Keep
  // the immediate hit response, but revisit the last witnessed ward after
  // one glance interval even while the striker remains fresh.
  const striker = strikerFocus(r, now),
    attacker = striker ? undefined : attackerFocus(r, now),
    glance =
      !!(striker || attacker) &&
      (!striker || now - t.tick >= ATTACKER_GLANCE_EVERY_TICKS) &&
      now % ATTACKER_GLANCE_EVERY_TICKS < ATTACKER_GLANCE_TICKS,
    focus = glance ? undefined : (striker ?? attacker);
  if (steer && focus) r.player.lookAtLocation(focus);
  if (steer && glance) r.player.lookAtLocation(t.head);
  if (witnessed(r.player, target)) {
    const previous = r.trail[r.trail.length - 1];
    if (previous && apart(previous.position, target.location) > 12)
      r.trail = [];
    if (!previous || apart(previous.position, target.location) >= 0.75) {
      r.trail.push({ position: { ...target.location }, tick: now });
      if (r.trail.length > 128) r.trail.shift();
    }
    refreshTrack(t, target, now);
    r.lastSeen = Date.now();
    if (steer && !focus) r.player.lookAtLocation(t.head);
    return;
  }
  t.state = "searching";
  if (!steer || focus || glance) return;
  searchGaze(r.player, t, now);
}

export function clearProtection(agent: string, owner?: string) {
  const r = records.get(agent);
  if (!r || (owner && r.owner !== owner)) return;
  lowerShield(r.player);
  records.delete(agent);
}
/** Bedrock raises a held shield while sneaking. Raise an offhand shield while
 * a confirmed attacker's hit or a projectile is imminent; lower it to strike,
 * move or when nothing threatens. Returns whether the shield is raised. */
export function shieldReflex(agent: string, owner: string, lower = false) {
  const r = records.get(agent);
  if (!r || r.owner !== owner || !active(r)) return false;
  const tick = system.currentTick;
  const raise =
    !lower &&
    holdsShield(r.player) &&
    incomingThreats(agent, owner).threats.some(
      (t) =>
        t.threatened_actor === "guardian" &&
        t.urgency === "high" &&
        t.expires_tick >= tick
    );
  try {
    if (r.player.isSneaking !== raise) r.player.isSneaking = raise;
  } catch {
    return false;
  }
  return raise;
}
export function protectionView(
  agent: string,
  owner: string
): ProtectionView | undefined {
  const r = records.get(agent);
  if (!r || r.owner !== owner) return undefined;
  if (!active(r)) {
    records.delete(agent);
    return undefined;
  }
  const target = world.getEntity(r.victim);
  let reason: string | undefined;
  if (target?.isValid && witnessed(r.player, target)) r.lastSeen = Date.now();
  if (!target?.isValid) reason = "TARGET_UNAVAILABLE";
  else if (target.dimension.id !== r.player.dimension.id)
    reason = "TARGET_DIMENSION_CHANGED";
  else if ((target.getComponent("minecraft:health")?.currentValue ?? 0) <= 0)
    reason = "TARGET_DEAD";
  r.events = r.events.filter((e) => e.expires_at > Date.now());
  const remembered = [...r.memory.entries()]
    .filter(([id]) => {
      const e = world.getEntity(id);
      return e?.isValid && !witnessed(r.player, e);
    })
    .slice(-8)
    .map(([entity_id, m]) => ({
      entity_id,
      type: m.type.replace(/^minecraft:/, ""),
      position: { ...m.position },
      age_ticks: system.currentTick - m.tick,
    }));
  return {
    registration: r.config.registration,
    player_entity_id: r.victim,
    player_name: r.name,
    events: r.events.map((e) => ({ ...e })),
    ...(remembered.length ? { remembered_attackers: remembered } : {}),
    observed_damage: r.damage,
    observed_self_damage: r.selfDamage,
    incoming: incomingThreats(agent, owner),
    incomplete: r.incomplete,
    ...(r.tracking.tick >= 0
      ? {
          tracking: {
            state: r.tracking.state,
            last_seen_tick: r.tracking.tick,
            last_seen_position: { ...r.tracking.position },
            reacquisitions: r.tracking.reacquisitions,
          },
        }
      : {}),
    ...(reason ? { reason } : {}),
  };
}
export function checkDefense(
  agent: string,
  owner: string,
  guard: ActionGuard["defense"],
  attacker: string | undefined
): void {
  const r = records.get(agent);
  if (
    !guard ||
    !r ||
    r.owner !== owner ||
    !active(r) ||
    guard.registration !== r.config.registration ||
    attacker !== guard.attacker_id
  )
    throw new Error("DEFENSE_NOT_AUTHORIZED");
  if ((r.player.getComponent("minecraft:health")?.currentValue ?? 0) <= 0)
    throw new Error("DEFENSE_PROTECTOR_DEAD");
  const currentVictim = world.getEntity(r.victim);
  if (currentVictim?.isValid && witnessed(r.player, currentVictim))
    r.lastSeen = Date.now();
  const evidence = r.events.find(
    (e) =>
      e.event_id === guard.event_id &&
      e.attacker_id === attacker &&
      (e.victim_id === r.victim || e.victim_id === r.player.id) &&
      e.expires_at > Date.now()
  );
  if (!evidence) throw new Error("AGGRESSION_EXPIRED");
  const target = world.getEntity(attacker!),
    victim = world.getEntity(r.victim);
  if (!target?.isValid || !victim?.isValid)
    throw new Error("DEFENSE_TARGET_UNAVAILABLE");
  if (victim.dimension.id !== r.player.dimension.id)
    throw new Error("DEFENSE_DIMENSION_CHANGED");
  if (!witnessed(r.player, target, true))
    throw new Error("DEFENSE_ATTACKER_NOT_VISIBLE");
  // Facing an attacker usually turns the ward out of view between glances.
  // Defense keeps the leash but tolerates a brief gap in sight of the ward.
  const selfDefense = evidence.victim_id === r.player.id;
  if (Date.now() - r.lastSeen > WARD_MEMORY_MS)
    throw new Error("DEFENSE_PLAYER_NOT_RECENTLY_SEEN");
  if (
    !selfDefense &&
    !pointInSight(
      r.player.dimension,
      r.player.getHeadLocation(),
      victim.getHeadLocation()
    )
  )
    throw new Error("DEFENSE_PLAYER_OCCLUDED");
  if (
    (target.getComponent("minecraft:health")?.currentValue ?? 0) <= 0 ||
    (victim.getComponent("minecraft:health")?.currentValue ?? 0) <= 0
  )
    throw new Error("DEFENSE_TARGET_DEAD");
  if (
    target.id === r.player.id ||
    target.id === victim.id ||
    (target.typeId === "minecraft:player" &&
      !r.config.allow_player_retaliation) ||
    [...records.values()].some(
      (other) =>
        active(other) &&
        other.victim === r.victim &&
        other.player.id === target.id
    )
  )
    throw new Error("DEFENSE_TARGET_EXCLUDED");
  // The leash limits pursuit, not self-defense: an attacker already within
  // strike reach may be fought wherever the guardian stands.
  const apart = (a: Point, b: Point) =>
    Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  if (
    apart(r.player.location, target.location) > STRIKE_REACH &&
    apart(r.player.location, victim.location) > r.config.max_chase_distance
  )
    throw new Error("DEFENSE_LEASH_EXCEEDED");
}

/** The remembered ward head when a fight should glance back at it; undefined
 * while the ward was seen recently enough for this evidence. */
export function wardGlance(
  agent: string,
  owner: string,
  defense: ActionGuard["defense"]
): Point | undefined {
  const r = records.get(agent);
  if (
    !r ||
    r.owner !== owner ||
    !active(r) ||
    r.config.registration !== defense?.registration
  )
    return undefined;
  return Date.now() - r.lastSeen > WARD_GLANCE_MS
    ? { ...r.tracking.head }
    : undefined;
}
/** Where the ward was last witnessed, for search and path planning. */
export function lastSeenWard(
  agent: string,
  owner: string,
  registration: string
): { position: Point; head: Point; tracking: boolean; age_ticks: number } {
  checkProtectionActive(agent, owner, registration);
  const t = records.get(agent)!.tracking;
  return {
    position: { ...t.position },
    head: { ...t.head },
    tracking: t.state === "tracking",
    age_ticks: system.currentTick - t.tick,
  };
}

/** A witnessed destination or the next retained corner; never hidden live motion. */
export function escortDestination(
  agent: string,
  owner: string,
  registration: string
): Point | undefined {
  checkProtectionActive(agent, owner, registration);
  const r = records.get(agent)!;
  const target = world.getEntity(r.victim);
  if (target?.isValid && target.dimension.id !== r.player.dimension.id) {
    r.trail = [];
    return undefined;
  }
  const reached = (pt: Point) =>
    apart(r.player.location, pt) < 0.75 &&
    Math.abs(r.player.location.y - pt.y) < 0.6;
  let passed = -1;
  for (let i = 0; i < r.trail.length; i++)
    if (reached(r.trail[i]!.position)) passed = i;
  if (passed >= 0) r.trail.splice(0, passed + 1);
  if (
    target?.isValid &&
    target.dimension.id === r.player.dimension.id &&
    witnessed(r.player, target)
  )
    return { ...target.location };
  r.trail = r.trail.filter((pt) => system.currentTick - pt.tick <= 600);
  while (r.trail.length && reached(r.trail[0]!.position)) r.trail.shift();
  if (r.trail[0]) return { ...r.trail[0].position };
  // The final sighting can fall between sampled trail points. Reach it before
  // searching, particularly when a stair obscures the ward's next step.
  return system.currentTick - r.tracking.tick <= 600 &&
    !reached(r.tracking.position)
    ? { ...r.tracking.position }
    : undefined;
}

/** Explicit persistent recovery. Loss of sight alone never authorizes teleport. */
export function recoverEscort(
  agent: string,
  owner: string,
  registration: string,
  view: NavigationView
): boolean {
  checkProtectionActive(agent, owner, registration);
  const r = records.get(agent)!,
    p = r.player;
  if (!r.config.rejoin || r.config.navigation_recovery === "never")
    return false;
  const ward = world
    .getAllPlayers()
    .find((e) => e.name === r.name && e.id !== p.id);
  if (
    !ward ||
    (ward.getComponent("minecraft:health")?.currentValue ?? 0) <= 0
  ) {
    delete r.separatedAt;
    return false;
  }
  const tick = system.currentTick;
  const differentDimension = ward.dimension.id !== p.dimension.id;
  const separated = differentDimension || apart(p.location, ward.location) > 64;
  if (separated) r.separatedAt ??= tick;
  else delete r.separatedAt;
  const reason =
    r.separatedAt !== undefined && tick - r.separatedAt >= 60
      ? differentDimension
        ? "DIMENSION_CHANGED"
        : "EXTREME_SEPARATION"
      : view.stalled_ticks >= 120 && view.recovery_attempts >= 2
        ? "NAVIGATION_FAILED"
        : undefined;
  if (
    !reason ||
    Date.now() - joinedAt(ward.id) < REJOIN_SETTLE_MS ||
    tick - (rejoins.get(agent) ?? -Infinity) < 300
  )
    return false;
  rejoinWard(p, ward);
  rejoins.set(agent, tick);
  if (rejoins.size > 256) rejoins.delete(rejoins.keys().next().value!);
  view.teleports++;
  view.last_teleport = {
    reason,
    tick,
    stalled_ticks: view.stalled_ticks,
    recovery_attempts: view.recovery_attempts,
  };
  r.victim = ward.id;
  r.tracking = newTrack(ward, tick);
  r.trail = [{ position: { ...ward.location }, tick }];
  r.lastSeen = Date.now();
  delete r.separatedAt;
  return true;
}
/** Tick of the latest hit or sighting involving the ward or guardian,
 * attributed or not, or -1. */
export function latestEventTick(agent: string, owner: string): number {
  const r = records.get(agent);
  if (!r || r.owner !== owner) return -1;
  return r.events.reduce(
    (latest, e) => (e.tick > latest ? e.tick : latest),
    -1
  );
}
/** Whether a high-urgency hit or projectile is about to reach either actor. */
export function imminentThreat(agent: string, owner: string): boolean {
  const tick = system.currentTick;
  return incomingThreats(agent, owner).threats.some(
    (t) => t.urgency === "high" && t.expires_tick >= tick
  );
}

export function isDefenseVisibilityFailure(reason: string): boolean {
  return [
    "DEFENSE_ATTACKER_NOT_VISIBLE",
    "DEFENSE_PLAYER_NOT_RECENTLY_SEEN",
    "DEFENSE_PLAYER_OCCLUDED",
  ].includes(reason);
}

/** Self-recovery needs an active assignment, not current sight of its beneficiary. */
export function checkProtectionActive(
  agent: string,
  owner: string,
  registration: string
): void {
  const r = records.get(agent);
  if (
    !r ||
    r.owner !== owner ||
    !active(r) ||
    r.config.registration !== registration
  )
    throw new Error("DEFENSE_NOT_AUTHORIZED");
}
/** Read only a currently witnessed assignment target; never pursue hidden live coordinates. */
export function protectionTarget(
  agent: string,
  owner: string,
  registration: string
): Entity {
  const r = records.get(agent);
  if (
    !r ||
    r.owner !== owner ||
    !active(r) ||
    r.config.registration !== registration
  )
    throw new Error("DEFENSE_NOT_AUTHORIZED");
  const victim = world.getEntity(r.victim);
  if (!victim?.isValid || !witnessed(r.player, victim))
    throw new Error("TARGET_NOT_VISIBLE");
  if ((victim.getComponent("minecraft:health")?.currentValue ?? 0) <= 0)
    throw new Error("TARGET_DEAD");
  r.lastSeen = Date.now();
  return victim;
}

/** Escape is non-attacking movement, still constrained to the observed ward's leash. */
export function checkProtectionStep(
  agent: string,
  owner: string,
  registration: string,
  next: Point,
  combat?: ActionGuard["defense"],
  regroup = false
): void {
  checkProtectionActive(agent, owner, registration);
  if (combat) checkDefense(agent, owner, combat, combat.attacker_id);
  const victim = combat
    ? world.getEntity(records.get(agent)!.victim)!
    : protectionTarget(agent, owner, registration);
  const r = records.get(agent)!;
  const distance = (point: Point) =>
    Math.hypot(
      point.x - victim.location.x,
      point.y - victim.location.y,
      point.z - victim.location.z
    );
  const nextDistance = distance(next),
    closer = nextDistance < distance(r.player.location) - 0.01;
  // Beyond the leash a step may still move back toward the ward.
  if (
    !Object.values(next).every(Number.isFinite) ||
    (nextDistance > r.config.max_chase_distance && !closer)
  )
    throw new Error("ESCAPE_LEASH_EXCEEDED");
  if (regroup && !closer) throw new Error("NO_REGROUP_PROGRESS");
}

/** Bounded current-view estimates. No AI target reads, damage cancellation or aggression fabrication. */
export function incomingThreats(
  agent: string,
  owner: string
): ThreatAssessment {
  const r = records.get(agent),
    tick = system.currentTick;
  const frame: ThreatAssessment = { tick, complete: false, threats: [] };
  if (!r || r.owner !== owner || !active(r)) return frame;
  if (r.incoming?.tick === tick) return r.incoming;
  r.incoming = frame;
  const victim = world.getEntity(r.victim);
  const targets: { entity: Entity; role: "guardian" | "ward" }[] = [
    { entity: r.player, role: "guardian" },
  ];
  if (victim?.isValid && witnessed(r.player, victim))
    targets.push({ entity: victim, role: "ward" });
  const confirmed = r.events.filter(
    (e) =>
      (e.cause === "entityAttack" || e.cause === "hostile_approach") &&
      e.expires_at > Date.now() &&
      e.attacker_id &&
      (e.victim_id === r.victim || e.victim_id === r.player.id)
  );
  frame.threats = estimateThreats(
    r.player,
    targets,
    confirmed.map((e) => e.attacker_id!),
    new Set([r.player.id, r.victim]),
    tick
  );
  const signature = frame.threats
    .map(
      (threat) =>
        `${threat.source_id}:${threat.threatened_entity_id}:${threat.urgency}`
    )
    .sort()
    .join("|");
  if (signature && signature !== r.threatSignature)
    notifyAgentChange(r.agent, r.owner, "threat");
  r.threatSignature = signature;
  return frame;
}
/** The guardian assignment, bound to agent and owner, while one is registered. */
export function protectionAssignment(
  agent: string,
  owner: string
): Assignment | undefined {
  if (!records.has(agent)) return undefined;
  return {
    kind: "protect",
    checkActive: (registration) =>
      checkProtectionActive(agent, owner, registration),
    grantsStrike: (guard, registration) =>
      !!guard?.defense && guard.defense.registration === registration,
    authorizeStrike: (guard, target) =>
      checkDefense(agent, owner, guard?.defense, target),
    checkStep: (registration, next, combat, regroup) =>
      checkProtectionStep(
        agent,
        owner,
        registration,
        next,
        combat?.defense,
        regroup
      ),
    isVisibilityFailure: isDefenseVisibilityFailure,
    target: (registration) => protectionTarget(agent, owner, registration),
    sighted: (registration) =>
      lastSeenWard(agent, owner, registration).tracking,
    lastSeen: (registration) => lastSeenWard(agent, owner, registration),
    glance: (guard) => wardGlance(agent, owner, guard?.defense),
    track: (steer) => trackProtection(agent, owner, steer),
    threats: () => incomingThreats(agent, owner),
    imminentThreat: () => imminentThreat(agent, owner),
    latestEventTick: () => latestEventTick(agent, owner),
    observedDamage: () => {
      const view = protectionView(agent, owner);
      return view
        ? { others: view.observed_damage, self: view.observed_self_damage ?? 0 }
        : undefined;
    },
    wardAttackerSince: (tick, currentTarget) => {
      const r = records.get(agent);
      if (!r || r.owner !== owner || !active(r)) return undefined;
      return r.events.find((event) => {
        if (
          event.tick <= tick ||
          event.damage <= 0 ||
          event.expires_at <= Date.now() ||
          event.victim_id !== r.victim ||
          !event.attacker_id ||
          event.attacker_id === currentTarget
        )
          return false;
        const target = world.getEntity(event.attacker_id);
        return target?.isValid && witnessed(r.player, target);
      })?.attacker_id;
    },
    shieldReflex: (lower) => shieldReflex(agent, owner, lower),
  };
}
