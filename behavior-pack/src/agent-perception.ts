import {
  world,
  EquipmentSlot,
  type Entity,
  type Player,
  type EntityDieAfterEvent,
  type EntityHurtAfterEvent,
} from "@minecraft/server";
import type { SimulatedPlayer } from "@minecraft/server-gametest";
import type { IncomingThreat, Point } from "./agent-protocol.js";
import { pointInSight } from "./entity-visual.js";
import { projectileContact, meleeContact } from "./threat-estimation.js";
/** A melee hit is felt from this far without being seen. */
const MELEE_REACH = 4;
/** Combat is noticed this close, even outside the view. */
const NOTICE_RANGE = 8;
/** Monster-family mobs that are neutral until provoked. */
const NEUTRAL_MONSTERS = new Set([
  "minecraft:enderman",
  "minecraft:zombie_pigman",
  "minecraft:piglin",
  "minecraft:spider",
]);
/** A synchronous native pass shares perception only until control returns to the
 * engine. Coordinates and facing are part of the key: turning/moving invalidates
 * sightings immediately. Combat authorization always requests a fresh sighting. */
interface PerceptionFrame {
  sightings: Map<string, { pose: string; seen: boolean }>;
  players?: Map<string, Player[]>;
}
let frame: PerceptionFrame | undefined;
export function withPerceptionFrame<T>(read: () => T): T {
  if (frame) return read();
  frame = { sightings: new Map() };
  try {
    return read();
  } finally {
    frame = undefined;
  }
}
/** Name resolution is shared by every hunt in this synchronous pass. Entity
 * validity and health are still checked live by the caller. */
export function playersNamed(name: string): Player[] {
  if (!frame) return world.getAllPlayers().filter((p) => p.name === name);
  if (!frame.players) {
    frame.players = new Map();
    for (const p of world.getAllPlayers()) {
      const named = frame.players.get(p.name) ?? [];
      named.push(p);
      frame.players.set(p.name, named);
    }
  }
  return (frame.players.get(name) ?? []).filter((p) => p.isValid);
}
/** In the character's field of view, within 32 blocks and not behind a wall. */
export function witnessed(
  p: SimulatedPlayer,
  e: Entity,
  fresh = false
): boolean {
  try {
    if (!e.isValid || p.dimension.id !== e.dimension.id) return false;
    const eye = p.getHeadLocation(),
      target = e.getHeadLocation(),
      d = { x: target.x - eye.x, y: target.y - eye.y, z: target.z - eye.z };
    if (Math.hypot(d.x, d.y, d.z) > 32) return false;
    const rot = p.getRotation(),
      yaw = (rot.y * Math.PI) / 180,
      pitch = (rot.x * Math.PI) / 180;
    const key = `${p.id}:${e.id}`;
    const pose = `${p.dimension.id}:${e.dimension.id}:${eye.x},${eye.y},${eye.z}:${target.x},${target.y},${target.z}:${rot.x},${rot.y}`;
    const cached = fresh ? undefined : frame?.sightings.get(key);
    if (cached?.pose === pose) return cached.seen;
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
    const seen =
      depth > 0 &&
      Math.abs(horizontal) <= depth * Math.tan((40 * Math.PI) / 180) &&
      Math.abs(vertical) <= depth * Math.tan((25 * Math.PI) / 180) &&
      pointInSight(p.dimension, eye, target);
    frame?.sightings.set(key, { pose, seen });
    return seen;
  } catch {
    return false;
  }
}
/** Nearby combat is noticed without being in view: close and not behind a wall. */
export function noticed(p: SimulatedPlayer, e: Entity): boolean {
  try {
    if (!e.isValid || p.dimension.id !== e.dimension.id) return false;
    const eye = p.getHeadLocation(),
      head = e.getHeadLocation();
    return (
      Math.hypot(head.x - eye.x, head.y - eye.y, head.z - eye.z) <=
        NOTICE_RANGE && pointInSight(p.dimension, eye, head)
    );
  } catch {
    return false;
  }
}
/** A melee striker is felt, not seen: within reach and not behind a wall. */
export function struckBy(p: SimulatedPlayer, e: Entity): boolean {
  try {
    return (
      e.isValid &&
      p.dimension.id === e.dimension.id &&
      Math.hypot(
        e.location.x - p.location.x,
        e.location.y - p.location.y,
        e.location.z - p.location.z
      ) <= MELEE_REACH &&
      pointInSight(p.dimension, p.getHeadLocation(), e.getHeadLocation())
    );
  } catch {
    return false;
  }
}
/** A living, unnamed monster that is not neutral until provoked. */
export function hostile(e: Entity): boolean {
  try {
    return (
      e.typeId !== "minecraft:player" &&
      !NEUTRAL_MONSTERS.has(e.typeId) &&
      !e.nameTag &&
      e.matches({ families: ["monster"] }) &&
      (e.getComponent("minecraft:health")?.currentValue ?? 0) > 0
    );
  } catch {
    return false;
  }
}

const hurtListeners: ((event: EntityHurtAfterEvent) => void)[] = [];
/** When each player last joined, for delaying a rejoin until chunks load. */
const joined = new Map<string, number>();
let subscribed = false;
/** One world subscription shared by every assignment registry. Subscribing
 * is deferred until the first registry needs it. */
export function onEntityHurt(listener: (event: EntityHurtAfterEvent) => void) {
  if (!subscribed) {
    world.afterEvents.playerSpawn.subscribe((event) => {
      if (event.initialSpawn) joined.set(event.player.id, Date.now());
    });
    world.afterEvents.entityHurt.subscribe((event) => {
      for (const l of hurtListeners) l(event);
    });
    subscribed = true;
  }
  hurtListeners.push(listener);
}
export function joinedAt(playerId: string): number {
  return joined.get(playerId) ?? 0;
}
const dieListeners: ((event: EntityDieAfterEvent) => void)[] = [];
/** Deaths, subscribed only once a registry needs kill attribution. */
export function onEntityDie(listener: (event: EntityDieAfterEvent) => void) {
  if (!dieListeners.length)
    world.afterEvents.entityDie.subscribe((event) => {
      for (const l of dieListeners) l(event);
    });
  dieListeners.push(listener);
}

export function lowerShield(p: SimulatedPlayer) {
  try {
    if (p.isValid && p.isSneaking) p.isSneaking = false;
  } catch {
    /* An invalid player has no shield to lower. */
  }
}
export function playerHasShield(p: SimulatedPlayer) {
  return (
    holdsShield(p) ||
    p
      .getComponent("minecraft:inventory")
      ?.container?.getItem(p.selectedSlotIndex)?.typeId === "minecraft:shield"
  );
}
export function holdsShield(p: SimulatedPlayer): boolean {
  try {
    return (
      p
        .getComponent("minecraft:equippable")
        ?.getEquipment(EquipmentSlot.Offhand)?.typeId === "minecraft:shield"
    );
  } catch {
    return false;
  }
}

/** Witnessed motion of a tracked entity. Hidden coordinates never update it. */
export interface Track {
  head: Point;
  position: Point;
  velocity: Point;
  tick: number;
  reacquisitions: number;
  state: "tracking" | "searching";
}
export function newTrack(target: Entity, tick: number): Track {
  return {
    head: { ...target.getHeadLocation() },
    position: { ...target.location },
    velocity: { x: 0, y: 0, z: 0 },
    tick,
    reacquisitions: 0,
    state: "tracking",
  };
}
/** Record a witnessed sighting of target. */
export function refreshTrack(t: Track, target: Entity, now: number) {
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
}
/** Look for a lost target: briefly lead its witnessed motion, then sweep. */
export function searchGaze(p: SimulatedPlayer, t: Track, now: number) {
  const age = now - t.tick;
  if (age <= 6) {
    // At most three ticks of extrapolation, only for the first 300 ms of loss.
    const lead = Math.min(3, age);
    p.lookAtLocation({
      x: t.head.x + t.velocity.x * lead,
      y: t.head.y + t.velocity.y * lead,
      z: t.head.z + t.velocity.z * lead,
    });
    return;
  }
  const eye = p.getHeadLocation();
  const baseYaw = Math.atan2(-(t.head.x - eye.x), t.head.z - eye.z);
  // A full horizontal sweep every 24 ticks, with elevated/depressed passes.
  const step = Math.floor((age - 7) / 2),
    yaw = baseYaw + ((step % 12) * Math.PI) / 6,
    pitch = ([0, -35, 35][Math.floor(step / 12) % 3]! * Math.PI) / 180;
  p.lookAtLocation({
    x: eye.x - Math.sin(yaw) * Math.cos(pitch) * 8,
    y: eye.y - Math.sin(pitch) * 8,
    z: eye.z + Math.cos(yaw) * Math.cos(pitch) * 8,
  });
}
/** Bounded current-view estimates of hits and projectiles about to reach
 * targets. Only witnessed projectiles and attackers count; a non-projectile
 * must be one of attackers, oldest first. No AI target reads, damage
 * cancellation or aggression fabrication. */
export function estimateThreats(
  observer: SimulatedPlayer,
  targets: { entity: Entity; role: "guardian" | "ward" }[],
  attackers: string[],
  exclude: Set<string>,
  tick: number
): IncomingThreat[] {
  const threats: IncomingThreat[] = [];
  const candidates = new Map<string, Entity>();
  for (const id of attackers.slice(-16)) {
    const e = world.getEntity(id);
    if (e?.isValid) candidates.set(e.id, e);
  }
  for (const e of observer.dimension.getEntities({
    location: observer.location,
    maxDistance: 24,
    closest: 48,
  }))
    candidates.set(e.id, e);
  for (const e of candidates.values()) {
    if (exclude.has(e.id)) continue;
    try {
      const projectile = !!e.getComponent("minecraft:projectile");
      if (!projectile && !attackers.includes(e.id)) continue;
      if (!witnessed(observer, e)) continue;
      const velocity = e.getVelocity();
      for (const { entity, role } of targets) {
        const speed = entity.getVelocity();
        const contact = projectile
          ? projectileContact(e.location, velocity, entity.location, speed)
          : meleeContact(
              e.location,
              velocity,
              e.getViewDirection(),
              entity.location,
              speed
            );
        if (contact === undefined) continue;
        const end = projectile
          ? {
              x: e.location.x + velocity.x * contact,
              y: e.location.y + velocity.y * contact,
              z: e.location.z + velocity.z * contact,
            }
          : entity.getHeadLocation();
        const begin = projectile ? e.location : e.getHeadLocation();
        if (
          Math.hypot(end.x - begin.x, end.y - begin.y, end.z - begin.z) >
            0.01 &&
          !pointInSight(e.dimension, begin, end)
        )
          continue;
        threats.push({
          source_id: e.id,
          kind: projectile ? "projectile_path" : "melee_approach",
          threatened_actor: role,
          threatened_entity_id: entity.id,
          urgency: contact <= (projectile ? 8 : 4) ? "high" : "watch",
          observed_tick: tick,
          expires_tick: tick + 2,
          prediction: "estimated",
          time_to_contact_ms: Math.ceil(contact * 50),
          evidence: projectile
            ? ["visible_projectile", "linear_path_intersects_actor"]
            : [
                "confirmed_attacker",
                "facing_actor",
                contact === 0 ? "within_estimated_reach" : "closing_distance",
              ],
        });
      }
    } catch {
      /* Unsupported motion readback is unknown, never safe or hostile. */
    }
  }
  threats.sort((a, b) => a.time_to_contact_ms - b.time_to_contact_ms);
  return threats.slice(0, 8);
}
