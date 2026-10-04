import { notifyAgentChange } from "./agent-events.js";
import {
  world,
  system,
  type Entity,
  type EntityDamageSource,
  type Player,
} from "@minecraft/server";
import type { SimulatedPlayer } from "@minecraft/server-gametest";
import type {
  ActionGuard,
  CombatEvidence,
  HuntConfig,
  HuntKill,
  HuntQuarryView,
  HuntView,
  Point,
  ThreatAssessment,
} from "./agent-protocol.js";
import type { Assignment } from "./agent-assignment.js";
import {
  witnessed,
  playersNamed,
  noticed,
  struckBy,
  onEntityHurt,
  onEntityDie,
  holdsShield,
  lowerShield,
  newTrack,
  refreshTrack,
  searchGaze,
  estimateThreats,
  type Track,
} from "./agent-perception.js";

/** Native hunt assignments: pursue and fight named players. Only a named,
 * resolved, living quarry inside the arena, past the head start and any
 * respawn grace, may be struck. A kill counts only when the hunter's own hit
 * or arrow kills the quarry. */
interface Quarry {
  name: string;
  /** The resolved player; entity IDs change on relog. */
  id?: string;
  state: HuntQuarryView["state"];
  kills: number;
  /** Died and not yet respawned. */
  dead: boolean;
  /** Killed by the hunter and out of the hunt (all_killed / first_kill). */
  out: boolean;
  graceUntil?: number;
  /** Witnessed motion only. */
  track?: Track;
}
interface Registration {
  config: HuntConfig;
  owner: string;
  agent: string;
  player: SimulatedPlayer;
  valid: () => boolean;
  /** Restricted principals may hunt only their own characters. */
  allowed?: (name: string, e?: Entity) => boolean;
  quarry: Quarry[];
  kills: HuntKill[];
  /** Hits on the hunter, for retaliation. */
  events: CombatEvidence[];
  selfDamage: number;
  quarryDamage: number;
  incomplete: boolean;
  incoming?: ThreatAssessment;
  threatSignature?: string;
  /** Where the latest felt hit came from. */
  focus?: { head: Point; tick: number };
  /** Head-start seconds last announced; 0 once the hunt has begun. */
  countdown?: number;
}
const records = new Map<string, Registration>();
let subscribed = false,
  sequence = 0;
/** Turn toward a felt hit this long. */
const HIT_CUE_TICKS = 10;
const VISIBILITY_FAILURES = [
  "HUNT_TARGET_NOT_VISIBLE",
  "DEFENSE_ATTACKER_NOT_VISIBLE",
];
function active(r: Registration): boolean {
  return r.config.expires_at > Date.now() && r.valid() && r.player.isValid;
}
function health(e: Entity): number {
  try {
    return e.getComponent("minecraft:health")?.currentValue ?? 0;
  } catch {
    return 0;
  }
}
const apart = (a: Point, b: Point) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
/** The arena is a vertical cylinder; no arena means unbounded. */
function inArena(r: Registration, p: Point): boolean {
  const a = r.config.arena;
  return !a || Math.hypot(p.x - a.center.x, p.z - a.center.z) <= a.radius;
}
function resolve(r: Registration, q: Quarry): Player | undefined {
  const found = playersNamed(q.name).filter((e) => e.id !== r.player.id);
  const e = found.length === 1 ? found[0] : undefined;
  return e && (!r.allowed || r.allowed(q.name, e)) ? e : undefined;
}
/** Derive every quarry's state from the live world. */
function refresh(r: Registration) {
  const now = Date.now();
  for (const q of r.quarry) {
    if (q.out) {
      q.state = "killed";
      continue;
    }
    const e = resolve(r, q);
    if (!e) {
      q.state = "offline";
      continue;
    }
    if (q.id !== e.id) {
      q.id = e.id;
      delete q.track;
    }
    if (health(e) <= 0) {
      q.dead = true;
      q.state = "respawning";
      continue;
    }
    if (q.dead) {
      q.dead = false;
      q.graceUntil = now + r.config.respawn_grace_ms;
    }
    q.state =
      e.dimension.id !== r.player.dimension.id
        ? "other_dimension"
        : !inArena(r, e.location)
          ? "out_of_bounds"
          : now < (q.graceUntil ?? 0)
            ? "grace"
            : "hunting";
  }
}
/** Best-effort chat and title announcements. */
function tell(e: Player, message: string, title?: string) {
  try {
    e.sendMessage(message);
    if (title)
      e.onScreenDisplay.setTitle(title, {
        fadeInDuration: 5,
        stayDuration: 50,
        fadeOutDuration: 10,
        subtitle: message,
      });
  } catch {
    /* Announcements never affect the hunt. */
  }
}
function announce(r: Registration, message: string, title?: string) {
  if (!r.config.announce) return;
  for (const q of r.quarry) {
    const e = resolve(r, q);
    if (e) tell(e, message, title);
  }
}
function record(r: Registration, evidence: Omit<CombatEvidence, "event_id">) {
  r.events = r.events.filter((e) => e.expires_at > Date.now());
  if (r.events.length >= 64) {
    r.events.shift();
    r.incomplete = true;
  }
  delete r.incoming;
  r.events.push({
    event_id: `hunt-${evidence.tick}-${++sequence}`,
    ...evidence,
  });
  notifyAgentChange(
    r.agent,
    r.owner,
    evidence.damage > 0 ? "damage" : "threat"
  );
}
/** The hunter's own hit or arrow. */
function byHunter(r: Registration, source: EntityDamageSource): boolean {
  if (source.damagingEntity?.id === r.player.id) return true;
  try {
    return (
      source.damagingProjectile?.getComponent("minecraft:projectile")?.owner
        ?.id === r.player.id
    );
  } catch {
    return false;
  }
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
      const hurt = event.hurtEntity,
        source = event.damageSource.damagingEntity,
        cause = event.damageSource.cause;
      if (hurt.id !== r.player.id) {
        if (
          byHunter(r, event.damageSource) &&
          r.quarry.some((q) => q.id === hurt.id)
        )
          r.quarryDamage += event.damage;
        continue;
      }
      const seen = !!source && witnessed(r.player, source);
      const attacker =
        source &&
        ((["entityAttack", "projectile", "entityExplosion"].includes(cause) &&
          (seen || noticed(r.player, source))) ||
          (cause === "entityAttack" && struckBy(r.player, source)))
          ? source.id
          : undefined;
      if (attacker) {
        // A quarry that strikes the hunter gives up its respawn grace.
        const q = r.quarry.find((q) => q.id === attacker);
        if (q?.graceUntil) q.graceUntil = 0;
        if (!seen)
          r.focus = {
            head: { ...source!.getHeadLocation() },
            tick: system.currentTick,
          };
      }
      record(r, {
        tick: system.currentTick,
        expires_at: Date.now() + r.config.aggression_ttl_ms,
        victim_id: r.player.id,
        ...(attacker ? { attacker_id: attacker } : {}),
        damage: event.damage,
        cause,
      });
      r.selfDamage += event.damage;
    }
  });
  onEntityDie((event) => {
    for (const r of records.values()) {
      if (!active(r)) continue;
      const q = r.quarry.find((q) => q.id === event.deadEntity.id);
      if (!q) continue;
      q.dead = true;
      q.state = "respawning";
      if (!byHunter(r, event.damageSource)) continue;
      q.kills++;
      if (r.kills.length >= 64) {
        r.kills.shift();
        r.incomplete = true;
      }
      r.kills.push({
        kill_id: `kill-${system.currentTick}-${++sequence}`,
        tick: system.currentTick,
        quarry_id: q.id!,
        name: q.name,
        cause: event.damageSource.cause,
      });
      if (r.config.until !== "limit") {
        q.out = true;
        q.state = "killed";
      }
      if (r.config.announce)
        try {
          world.sendMessage(`§c${r.player.name} hunted down ${q.name}.`);
        } catch {
          /* Announcements never affect the hunt. */
        }
    }
  });
  subscribed = true;
}
export function registerHunt(
  agent: string,
  owner: string,
  p: SimulatedPlayer,
  config: HuntConfig,
  valid: () => boolean,
  allowed?: (name: string, e?: Entity) => boolean
): HuntView {
  subscribe();
  for (const [key, r] of records) if (!active(r)) records.delete(key);
  if (records.size >= 64 && !records.has(agent))
    throw new Error("HUNT_CAPACITY");
  const names = [...new Set(config.players)];
  if (
    !names.length ||
    names.length > 8 ||
    names.length !== config.players.length
  )
    throw new Error("INVALID_HUNT");
  if (names.includes(p.name)) throw new Error("HUNT_SELF");
  if (allowed && names.some((name) => !allowed(name)))
    throw new Error("HUNT_TARGET_FORBIDDEN");
  const r: Registration = {
    config,
    owner,
    agent,
    player: p,
    valid,
    ...(allowed ? { allowed } : {}),
    quarry: names.map((name) => ({
      name,
      state: "offline",
      kills: 0,
      dead: false,
      out: false,
    })),
    kills: [],
    events: [],
    selfDamage: 0,
    quarryDamage: 0,
    incomplete: false,
  };
  refresh(r);
  records.set(agent, r);
  const wait = Math.ceil((config.hunting_from - Date.now()) / 1000);
  announce(
    r,
    `${p.name} is hunting you!${wait > 0 ? ` You have a ${wait} s head start.` : ""}`,
    "§cYou are being hunted"
  );
  return huntView(agent, owner)!;
}
export function clearHunt(agent: string, owner?: string) {
  const r = records.get(agent);
  if (!r || (owner && r.owner !== owner)) return;
  lowerShield(r.player);
  try {
    if (r.player.isValid) r.player.isSprinting = false;
  } catch {
    /* An invalid player is not sprinting. */
  }
  records.delete(agent);
  announce(r, `${r.player.name} stopped hunting you.`);
}
function owned(agent: string, owner: string): Registration | undefined {
  const r = records.get(agent);
  if (!r || r.owner !== owner) return undefined;
  if (!active(r)) {
    records.delete(agent);
    return undefined;
  }
  return r;
}
/** Head-start countdown, then the start of the hunt, on the action bar. */
function countdown(r: Registration) {
  const left = Math.max(
    0,
    Math.ceil((r.config.hunting_from - Date.now()) / 1000)
  );
  if (left === r.countdown || !r.config.announce) return;
  r.countdown = left;
  for (const q of r.quarry) {
    const e = resolve(r, q);
    try {
      e?.onScreenDisplay.setActionBar(
        left ? `§eThe hunt begins in ${left}` : "§cThe hunt has begun"
      );
    } catch {
      /* Announcements never affect the hunt. */
    }
  }
}
/** The nearest witnessed confirmed attacker the hunter may retaliate against. */
function attackerHead(r: Registration): Point | undefined {
  let best: { head: Point; d: number } | undefined;
  for (const id of new Set(
    r.events
      .filter((e) => e.attacker_id && e.expires_at > Date.now())
      .map((e) => e.attacker_id!)
  )) {
    const e = world.getEntity(id);
    if (!e?.isValid || !retaliable(r, e) || !witnessed(r.player, e)) continue;
    const head = e.getHeadLocation(),
      d = apart(r.player.location, head);
    if (!best || d < best.d) best = { head, d };
  }
  return best?.head;
}
function retaliable(r: Registration, e: Entity): boolean {
  const mode = r.config.allow_retaliation;
  return (
    e.id !== r.player.id &&
    mode !== "none" &&
    (e.typeId !== "minecraft:player" || mode === "mobs_and_players")
  );
}
/** The most recently witnessed quarry. */
function latestTrack(r: Registration): Track | undefined {
  let best: Track | undefined;
  for (const q of r.quarry)
    if (q.track && q.state !== "killed" && (!best || q.track.tick > best.tick))
      best = q.track;
  return best;
}
/** Per tick: refresh witnessed quarry motion; while idle, face a felt hit,
 * else the nearest seen or heard quarry, else a known attacker, else scan
 * where a quarry was last seen. Heard means within 8 blocks and not behind
 * a wall. The head start keeps the hunter's eyes on the ground. */
export function trackHunt(agent: string, owner: string, steer: boolean) {
  const r = owned(agent, owner);
  if (!r) return;
  refresh(r);
  const now = system.currentTick;
  if (steer) huntShield(agent, owner);
  countdown(r);
  if (Date.now() < r.config.hunting_from) {
    if (steer) {
      const l = r.player.location;
      r.player.lookAtLocation({ x: l.x, y: l.y - 4, z: l.z + 0.01 });
    }
    return;
  }
  let seen: { head: Point; d: number } | undefined,
    heard: { head: Point; d: number } | undefined;
  for (const q of r.quarry) {
    if (!q.id || !["hunting", "grace", "out_of_bounds"].includes(q.state))
      continue;
    const e = world.getEntity(q.id);
    if (!e?.isValid) continue;
    const d = apart(r.player.location, e.location);
    if (witnessed(r.player, e)) {
      if (q.track) refreshTrack(q.track, e, now);
      else q.track = newTrack(e, now);
      if (q.state === "hunting" && (!seen || d < seen.d))
        seen = { head: q.track.head, d };
    } else {
      if (q.track) q.track.state = "searching";
      if (
        q.state === "hunting" &&
        noticed(r.player, e) &&
        (!heard || d < heard.d)
      )
        heard = { head: e.getHeadLocation(), d };
    }
  }
  if (!steer) return;
  const felt =
    r.focus && now - r.focus.tick <= HIT_CUE_TICKS ? r.focus.head : undefined;
  const look = felt ?? seen?.head ?? heard?.head ?? attackerHead(r);
  if (look) {
    r.player.lookAtLocation(look);
    return;
  }
  const lost = latestTrack(r);
  if (lost) searchGaze(r.player, lost, now);
}
export function huntThreats(agent: string, owner: string): ThreatAssessment {
  const tick = system.currentTick;
  const frame: ThreatAssessment = { tick, complete: false, threats: [] };
  const r = owned(agent, owner);
  if (!r) return frame;
  if (r.incoming?.tick === tick) return r.incoming;
  r.incoming = frame;
  const attackers = [
    ...r.events
      .filter(
        (e) =>
          e.cause === "entityAttack" &&
          e.expires_at > Date.now() &&
          e.attacker_id
      )
      .map((e) => e.attacker_id!),
    // Quarries are adversaries whether or not they have struck yet.
    ...r.quarry
      .filter((q) => q.id && (q.state === "hunting" || q.state === "grace"))
      .map((q) => q.id!),
  ];
  frame.threats = estimateThreats(
    r.player,
    [{ entity: r.player, role: "guardian" }],
    attackers,
    new Set([r.player.id]),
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
/** Raise an offhand shield while a hit or projectile is imminent. */
function huntShield(agent: string, owner: string, lower = false): boolean {
  const r = owned(agent, owner);
  if (!r) return false;
  const tick = system.currentTick;
  const raise =
    !lower &&
    holdsShield(r.player) &&
    huntThreats(agent, owner).threats.some(
      (t) => t.urgency === "high" && t.expires_tick >= tick
    );
  try {
    if (r.player.isSneaking !== raise) r.player.isSneaking = raise;
  } catch {
    return false;
  }
  return raise;
}
export function huntView(agent: string, owner: string): HuntView | undefined {
  const r = owned(agent, owner);
  if (!r) return undefined;
  refresh(r);
  r.events = r.events.filter((e) => e.expires_at > Date.now());
  return {
    registration: r.config.registration,
    quarry: r.quarry.map((q) => ({
      name: q.name,
      ...(q.id ? { entity_id: q.id } : {}),
      state: q.state,
      kills: q.kills,
      ...(q.state === "grace" ? { grace_until: q.graceUntil! } : {}),
      ...(q.track
        ? {
            last_seen: {
              position: { ...q.track.position },
              tick: q.track.tick,
            },
          }
        : {}),
    })),
    kills: r.kills.map((k) => ({ ...k })),
    events: r.events.map((e) => ({ ...e })),
    observed_self_damage: r.selfDamage,
    observed_quarry_damage: r.quarryDamage,
    incoming: huntThreats(agent, owner),
    hunting_from: r.config.hunting_from,
    incomplete: r.incomplete,
  };
}
function checkHuntActive(agent: string, owner: string, registration: string) {
  const r = owned(agent, owner);
  if (!r || r.config.registration !== registration)
    throw new Error("HUNT_NOT_AUTHORIZED");
  return r;
}
/** Full authorization to strike or pursue a quarry, every tick. */
export function checkHunt(
  agent: string,
  owner: string,
  guard: ActionGuard["hunt"],
  target: string | undefined
): void {
  const r = owned(agent, owner);
  if (
    !guard ||
    !r ||
    guard.registration !== r.config.registration ||
    target !== guard.quarry_id
  )
    throw new Error("HUNT_NOT_AUTHORIZED");
  if (health(r.player) <= 0) throw new Error("HUNTER_DEAD");
  if (Date.now() < r.config.hunting_from) throw new Error("HUNT_HEAD_START");
  refresh(r);
  const q = r.quarry.find((q) => q.id === target);
  if (!q) throw new Error("HUNT_TARGET_EXCLUDED");
  if (q.state !== "hunting") throw new Error(`QUARRY_${q.state.toUpperCase()}`);
  const e = world.getEntity(target!);
  if (!e?.isValid) throw new Error("HUNT_TARGET_UNAVAILABLE");
  if (!witnessed(r.player, e, true)) throw new Error("HUNT_TARGET_NOT_VISIBLE");
  if (!inArena(r, r.player.location)) throw new Error("ARENA_EXCEEDED");
}
/** Self-defense against a witnessed non-quarry attacker that hit the hunter. */
function checkRetaliation(
  agent: string,
  owner: string,
  guard: ActionGuard["defense"],
  attacker: string | undefined
): void {
  const r = owned(agent, owner);
  if (
    !guard ||
    !r ||
    guard.registration !== r.config.registration ||
    attacker !== guard.attacker_id
  )
    throw new Error("HUNT_NOT_AUTHORIZED");
  if (health(r.player) <= 0) throw new Error("HUNTER_DEAD");
  const evidence = r.events.find(
    (e) =>
      e.event_id === guard.event_id &&
      e.attacker_id === attacker &&
      e.victim_id === r.player.id &&
      e.expires_at > Date.now()
  );
  if (!evidence) throw new Error("AGGRESSION_EXPIRED");
  const e = world.getEntity(attacker!);
  if (!e?.isValid) throw new Error("DEFENSE_TARGET_UNAVAILABLE");
  if (!witnessed(r.player, e, true))
    throw new Error("DEFENSE_ATTACKER_NOT_VISIBLE");
  if (health(e) <= 0) throw new Error("DEFENSE_TARGET_DEAD");
  if (!retaliable(r, e)) throw new Error("DEFENSE_TARGET_EXCLUDED");
  if (!inArena(r, r.player.location)) throw new Error("ARENA_EXCEEDED");
}
/** A voluntary step stays in the arena, or at least moves back toward it. */
function checkHuntStep(
  agent: string,
  owner: string,
  registration: string,
  next: Point
) {
  const r = checkHuntActive(agent, owner, registration);
  const a = r.config.arena;
  if (!Object.values(next).every(Number.isFinite))
    throw new Error("ARENA_EXCEEDED");
  if (!a || inArena(r, next)) return;
  const out = (p: Point) => Math.hypot(p.x - a.center.x, p.z - a.center.z);
  if (out(next) >= out(r.player.location) - 0.01)
    throw new Error("ARENA_EXCEEDED");
}
/** The nearest witnessed huntable quarry. */
function huntTarget(agent: string, owner: string, registration: string) {
  const r = checkHuntActive(agent, owner, registration);
  let best: { e: Entity; d: number } | undefined;
  for (const q of r.quarry) {
    const e = q.id && q.state === "hunting" ? world.getEntity(q.id) : undefined;
    if (!e?.isValid || !witnessed(r.player, e)) continue;
    const d = apart(r.player.location, e.location);
    if (!best || d < best.d) best = { e, d };
  }
  if (!best) throw new Error("TARGET_NOT_VISIBLE");
  return best.e;
}
function quarrySighted(agent: string, owner: string, registration: string) {
  const r = checkHuntActive(agent, owner, registration);
  return r.quarry.some((q) => {
    const e = q.id && q.state === "hunting" ? world.getEntity(q.id) : undefined;
    return !!e?.isValid && (witnessed(r.player, e) || noticed(r.player, e));
  });
}
/** The hunt assignment, bound to agent and owner, while one is registered. */
export function huntAssignment(
  agent: string,
  owner: string
): Assignment | undefined {
  if (!records.has(agent)) return undefined;
  const authorize = (guard: ActionGuard | undefined, target?: string) =>
    guard?.hunt
      ? checkHunt(agent, owner, guard.hunt, target)
      : checkRetaliation(agent, owner, guard?.defense, target);
  return {
    kind: "hunt",
    checkActive: (registration) => {
      checkHuntActive(agent, owner, registration);
    },
    grantsStrike: (guard, registration) =>
      guard?.hunt?.registration === registration ||
      guard?.defense?.registration === registration,
    authorizeStrike: authorize,
    checkStep: (registration, next, combat) => {
      checkHuntStep(agent, owner, registration, next);
      if (combat)
        authorize(
          combat,
          combat.hunt?.quarry_id ?? combat.defense?.attacker_id
        );
    },
    isVisibilityFailure: (reason) => VISIBILITY_FAILURES.includes(reason),
    target: (registration) => huntTarget(agent, owner, registration),
    lastSeen: (registration) => {
      const r = checkHuntActive(agent, owner, registration);
      const t = latestTrack(r);
      if (!t) throw new Error("QUARRY_UNKNOWN");
      return {
        position: { ...t.position },
        head: { ...t.head },
        tracking: t.state === "tracking",
        age_ticks: system.currentTick - t.tick,
      };
    },
    sighted: (registration) => quarrySighted(agent, owner, registration),
    glance: () => undefined,
    track: (steer) => trackHunt(agent, owner, steer),
    threats: () => huntThreats(agent, owner),
    imminentThreat: () => {
      const tick = system.currentTick;
      return huntThreats(agent, owner).threats.some(
        (t) => t.urgency === "high" && t.expires_tick >= tick
      );
    },
    latestEventTick: () =>
      (owned(agent, owner)?.events ?? []).reduce(
        (latest, e) => (e.tick > latest ? e.tick : latest),
        -1
      ),
    observedDamage: () => {
      const r = owned(agent, owner);
      return r ? { others: r.quarryDamage, self: r.selfDamage } : undefined;
    },
    shieldReflex: (lower) => huntShield(agent, owner, lower),
  };
}
