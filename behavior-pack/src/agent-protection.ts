import { world, system, type Entity } from "@minecraft/server";
import type { SimulatedPlayer } from "@minecraft/server-gametest";
import type {
  CombatEvidence,
  ProtectionConfig,
  ProtectionView,
  ActionGuard,
  Point,
} from "./agent-protocol.js";
import { pointInSight } from "./entity-visual.js";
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
  tracking: {
    head: Point;
    position: Point;
    velocity: Point;
    tick: number;
    reacquisitions: number;
    state: "tracking" | "searching";
  };
}
const records = new Map<string, Registration>();
let subscribed = false,
  sequence = 0;
export function witnessed(p: SimulatedPlayer, e: Entity): boolean {
  try {
    if (!e.isValid || p.dimension.id !== e.dimension.id) return false;
    const eye = p.getHeadLocation(),
      target = e.getHeadLocation(),
      d = { x: target.x - eye.x, y: target.y - eye.y, z: target.z - eye.z };
    if (Math.hypot(d.x, d.y, d.z) > 32) return false;
    const rot = p.getRotation(),
      yaw = (rot.y * Math.PI) / 180,
      pitch = (rot.x * Math.PI) / 180;
    const forward = {
      x: -Math.sin(yaw) * Math.cos(pitch),
      y: -Math.sin(pitch),
      z: Math.cos(yaw) * Math.cos(pitch),
    };
    const right = { x: Math.cos(yaw), y: 0, z: Math.sin(yaw) };
    const depth = d.x * forward.x + d.y * forward.y + d.z * forward.z;
    const horizontal = d.x * right.x + d.z * right.z;
    const vertical =
      d.x * (-Math.sin(yaw) * Math.sin(pitch)) +
      d.y * Math.cos(pitch) +
      d.z * Math.cos(yaw) * Math.sin(pitch);
    return (
      depth > 0 &&
      Math.abs(horizontal) <= depth * Math.tan((40 * Math.PI) / 180) &&
      Math.abs(vertical) <= depth * Math.tan((25 * Math.PI) / 180) &&
      pointInSight(p.dimension, eye, target)
    );
  } catch {
    return false;
  }
}
function active(r: Registration): boolean {
  return r.config.expires_at > Date.now() && r.valid() && r.player.isValid;
}
function subscribe() {
  if (subscribed) return;
  world.afterEvents.entityHurt.subscribe((event) => {
    if (event.damage <= 0) return;
    for (const [key, r] of records) {
      if (!active(r)) {
        records.delete(key);
        continue;
      }
      const self = event.hurtEntity.id === r.player.id;
      if (
        !self &&
        (event.hurtEntity.id !== r.victim ||
          !witnessed(r.player, event.hurtEntity))
      )
        continue;
      if (!self) r.lastSeen = Date.now();
      const source = event.damageSource.damagingEntity;
      const attacker =
        source &&
        ["entityAttack", "projectile", "entityExplosion"].includes(
          event.damageSource.cause
        ) &&
        witnessed(r.player, source)
          ? source.id
          : undefined;
      r.events = r.events.filter((e) => e.expires_at > Date.now());
      if (r.events.length >= 64) {
        r.events.shift();
        r.incomplete = true;
      }
      r.events.push({
        event_id: `combat-${system.currentTick}-${++sequence}`,
        tick: system.currentTick,
        expires_at: Date.now() + r.config.aggression_ttl_ms,
        victim_id: event.hurtEntity.id,
        ...(attacker ? { attacker_id: attacker } : {}),
        damage: event.damage,
        cause: event.damageSource.cause,
      });
      if (self) r.selfDamage += event.damage;
      else r.damage += event.damage;
    }
  });
  subscribed = true;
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
  const candidates = world
    .getAllPlayers()
    .filter(
      (e) =>
        e.id !== p.id &&
        (config.player_entity_id
          ? e.id === config.player_entity_id
          : e.name === config.player) &&
        witnessed(p, e)
    );
  if (candidates.length !== 1) throw new Error("PROTECTED_PLAYER_NOT_VISIBLE");
  const target = candidates[0]!;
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
    lastSeen: Date.now(),
    tracking: {
      head: { ...target.getHeadLocation() },
      position: { ...target.location },
      velocity: { x: 0, y: 0, z: 0 },
      tick: system.currentTick,
      reacquisitions: 0,
      state: "tracking",
    },
  };
  records.set(agent, r);
  return protectionView(agent, owner)!;
}
/** Refresh only witnessed motion. Camera work is owned by the idle native loop,
 * never an outstanding attack/use/turn. Hidden coordinates are used only by
 * witnessed() to test perception, never as a look target or motion estimate. */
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
  const target = world.getEntity(r.victim);
  if (!target?.isValid || target.dimension.id !== r.player.dimension.id) return;
  const t = r.tracking,
    now = system.currentTick;
  if (witnessed(r.player, target)) {
    const head = target.getHeadLocation(),
      dt = now - t.tick;
    if (t.state === "searching") t.reacquisitions++;
    // Long gaps and teleports provide no reliable velocity estimate.
    const delta = {
      x: head.x - t.head.x,
      y: head.y - t.head.y,
      z: head.z - t.head.z,
    };
    if (dt > 0)
      t.velocity =
        dt <= 4 && Math.hypot(delta.x, delta.y, delta.z) / dt <= 0.8
          ? { x: delta.x / dt, y: delta.y / dt, z: delta.z / dt }
          : { x: 0, y: 0, z: 0 };
    t.head = { ...head };
    t.position = { ...target.location };
    t.tick = now;
    t.state = "tracking";
    r.lastSeen = Date.now();
    if (steer) r.player.lookAtLocation(t.head);
    return;
  }
  t.state = "searching";
  if (!steer) return;
  const age = now - t.tick;
  if (age <= 6) {
    // At most three ticks of extrapolation, only for the first 300 ms of loss.
    const lead = Math.min(3, age);
    r.player.lookAtLocation({
      x: t.head.x + t.velocity.x * lead,
      y: t.head.y + t.velocity.y * lead,
      z: t.head.z + t.velocity.z * lead,
    });
    return;
  }
  const eye = r.player.getHeadLocation();
  const baseYaw = Math.atan2(-(t.head.x - eye.x), t.head.z - eye.z);
  // A full horizontal sweep every 24 ticks, with elevated/depressed passes.
  const step = Math.floor((age - 7) / 2),
    yaw = baseYaw + ((step % 12) * Math.PI) / 6,
    pitch = ([0, -35, 35][Math.floor(step / 12) % 3]! * Math.PI) / 180;
  r.player.lookAtLocation({
    x: eye.x - Math.sin(yaw) * Math.cos(pitch) * 8,
    y: eye.y - Math.sin(pitch) * 8,
    z: eye.z + Math.cos(yaw) * Math.cos(pitch) * 8,
  });
}

export function clearProtection(agent: string, owner?: string) {
  if (!owner || records.get(agent)?.owner === owner) records.delete(agent);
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
  return {
    registration: r.config.registration,
    player_entity_id: r.victim,
    player_name: r.name,
    events: r.events.map((e) => ({ ...e })),
    observed_damage: r.damage,
    observed_self_damage: r.selfDamage,
    incomplete: r.incomplete,
    tracking: {
      state: r.tracking.state,
      last_seen_tick: r.tracking.tick,
      last_seen_position: { ...r.tracking.position },
      reacquisitions: r.tracking.reacquisitions,
    },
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
  if (!witnessed(r.player, target))
    throw new Error("DEFENSE_ATTACKER_NOT_VISIBLE");
  if (Date.now() - r.lastSeen > 2000)
    throw new Error("DEFENSE_PLAYER_NOT_RECENTLY_SEEN");
  if (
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
  if (
    Math.hypot(
      r.player.location.x - victim.location.x,
      r.player.location.y - victim.location.y,
      r.player.location.z - victim.location.z
    ) > r.config.max_chase_distance ||
    (r.player.getComponent("minecraft:health")?.currentValue ?? 0) <= 6
  )
    throw new Error("DEFENSE_LEASH_OR_HEALTH");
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
  next: Point
): void {
  const victim = protectionTarget(agent, owner, registration);
  const r = records.get(agent)!;
  if (
    !Object.values(next).every(Number.isFinite) ||
    Math.hypot(
      next.x - victim.location.x,
      next.y - victim.location.y,
      next.z - victim.location.z
    ) > r.config.max_chase_distance
  )
    throw new Error("ESCAPE_LEASH_EXCEEDED");
}
