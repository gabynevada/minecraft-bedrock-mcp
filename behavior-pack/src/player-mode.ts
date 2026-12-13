import {
  GameMode,
  ItemStack,
  system,
  world,
  type Player,
  type Vector3,
  type Container,
} from "@minecraft/server";
import type { SimulatedPlayer } from "@minecraft/server-gametest";
import { onEntityHurt } from "./agent-perception.js";
import type { Managed } from "./agent-registry.js";
import type {
  AgentInput,
  PlayerEvent,
  playerRecipes,
} from "./agent-protocol.js";

export function requireSurvival(p: SimulatedPlayer) {
  if (
    p.getGameMode() !== GameMode.Survival ||
    p.dimension.id !== "minecraft:overworld"
  )
    throw new Error("PLAYER_MODE_UNAVAILABLE");
}

/** Resolve relative inputs only when the step starts, including queued steps. */
export function resolveControl(
  p: SimulatedPlayer,
  input: AgentInput
): AgentInput {
  requireSurvival(p);
  if (input.action === "turn") {
    const r = p.getRotation();
    return {
      ...input,
      yaw: ((r.y + input.yaw! + 540) % 360) - 180,
      pitch: Math.min(89, Math.max(-89, r.x + input.pitch!)),
    };
  }
  if (input.action === "mine" || input.action === "place") {
    const hit = p.getBlockFromViewDirection({
      maxDistance: 4.5,
      includeLiquidBlocks: true,
      includePassableBlocks: true,
    });
    if (!hit) throw new Error("NO_TARGET");
    return { ...input, position: hit.block.location, face: hit.face };
  }
  return input;
}

const inboxes = new WeakMap<Managed, PlayerEvent[]>();
const lastChat = new WeakMap<Managed, number>();
// Sample only this character's own motion. Walking, terrain and overlapping
// hits can all affect it. Never use an attacker's pose or identity.
const lastImpact = new WeakMap<
  Managed,
  { id: number; tick: number; x: number; z: number }
>();
export function senses(m: Managed): PlayerEvent[] {
  const events = inboxes.get(m)?.slice() ?? [];
  const impact = lastImpact.get(m);
  const player = m.player;
  if (!impact || !player?.isValid || system.currentTick - impact.tick > 8)
    return events;
  const at = player.location;
  const dx = at.x - impact.x,
    dz = at.z - impact.z;
  const distance = Math.hypot(dx, dz);
  if (distance < 0.15 || distance > 2.5) return events;
  const relative =
    (Math.atan2(-dx, dz) * 180) / Math.PI - player.getRotation().y;
  const yaw = Math.round(relative / 45) * 45;
  return events.map((e) =>
    e.kind === "damage" && e.id === impact.id
      ? { ...e, push_yaw: ((yaw + 540) % 360) - 180 }
      : e
  );
}
export function lastEvent(m: Managed) {
  const events = inboxes.get(m);
  return events?.[events.length - 1]?.id ?? 0;
}
function hear(m: Managed, event: PlayerEvent) {
  const events = inboxes.get(m) ?? [];
  events.push(event);
  if (events.length > 12) events.shift();
  inboxes.set(m, events);
}
function nearby(p: Player, sender: Player, pos: Vector3, range: number) {
  if (p.id === sender.id || p.dimension.id !== sender.dimension.id)
    return false;
  const at = p.location;
  return Math.hypot(pos.x - at.x, pos.y - at.y, pos.z - at.z) <= range;
}
function clean(text: string) {
  return text.replace(/[§\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 160);
}
function receive(
  p: Player,
  from: Player,
  message: string,
  agents: Map<string, Managed>
) {
  for (const m of agents.values()) {
    if (m.playerBound && m.player?.isValid && m.player.id === p.id) {
      hear(m, {
        kind: "chat",
        id: lastEvent(m) + 1,
        from: clean(from.name),
        message: clean(message),
      });
      break;
    }
  }
}
export function say(
  m: Managed,
  p: SimulatedPlayer,
  message: string,
  agents: Map<string, Managed>
) {
  if (system.currentTick - (lastChat.get(m) ?? -100) < 20)
    throw new Error("CHAT_COOLDOWN");
  lastChat.set(m, system.currentTick);
  for (const other of world.getAllPlayers()) {
    if (!nearby(other, p, p.location, 24)) continue;
    other.sendMessage("<" + p.name + "> " + message);
    receive(other, p, message, agents);
  }
}

export function listen(agents: Map<string, Managed>) {
  // A player can feel damage without seeing its source. Never forward the
  // source entity, its location or the native event.
  onEntityHurt(({ hurtEntity, damage, damageSource }) => {
    if (hurtEntity.typeId !== "minecraft:player" || !(damage > 0)) return;
    for (const m of agents.values()) {
      if (!m.playerBound || !m.player?.isValid || m.player.id !== hurtEntity.id)
        continue;
      const id = lastEvent(m) + 1;
      if (
        damageSource.cause === "entityAttack" ||
        damageSource.cause === "projectile"
      ) {
        const { x, z } = hurtEntity.location;
        lastImpact.set(m, { id, x, z, tick: system.currentTick });
      } else lastImpact.delete(m);
      hear(m, {
        id,
        kind: "damage",
        amount: damage,
        cause: damageSource.cause,
      });
      break;
    }
  });
  world.afterEvents.chatSend?.subscribe(({ sender, message, targets }) => {
    if (targets !== undefined) return;
    for (const m of agents.values()) {
      const p = m.player;
      if (m.playerBound && p?.isValid && nearby(p, sender, sender.location, 24))
        hear(m, {
          kind: "chat",
          id: lastEvent(m) + 1,
          from: clean(sender.name),
          message: clean(message),
        });
    }
  });
  const sound = (
    kind: "block_break" | "block_place",
    sender: Player,
    pos: Vector3
  ) => {
    for (const m of agents.values()) {
      const p = m.player;
      if (!m.playerBound || !p?.isValid || !nearby(p, sender, pos, 8)) continue;
      const at = p.location;
      const angle =
        (Math.atan2(at.x - pos.x, pos.z - at.z) * 180) / Math.PI -
        p.getRotation().y;
      const direction = (["front", "right", "back", "left"] as const)[
        Math.floor(((angle + 765) % 360) / 90)
      ]!;
      hear(m, { kind, id: lastEvent(m) + 1, direction });
    }
  };
  world.afterEvents.playerBreakBlock?.subscribe((e) =>
    sound("block_break", e.player, e.block.location)
  );
  world.afterEvents.playerPlaceBlock?.subscribe((e) =>
    sound("block_place", e.player, e.block.location)
  );
}

// SimulatedPlayer has no crafting UI. These fixed inventory-grid recipes
// consume only ordinary unlocked ingredients, never caller-specified outputs.
const recipes: Record<
  (typeof playerRecipes)[number],
  [number, ...[string, number][]]
> = {
  oak_planks: [4, ["oak_log", 1]],
  stick: [4, ["oak_planks", 2]],
  crafting_table: [1, ["oak_planks", 4]],
  torch: [4, ["coal", 1], ["stick", 1]],
};
export function craft(c: Container, recipe: string) {
  if (!Object.prototype.hasOwnProperty.call(recipes, recipe))
    throw new Error("UNKNOWN_RECIPE");
  const [count, ...ingredients] = recipes[recipe as keyof typeof recipes];
  const before = Array.from({ length: c.size }, (_, i) => c.getItem(i));
  const next = before.slice();
  for (const [name, amount] of ingredients) {
    const material = new ItemStack("minecraft:" + name);
    let needed = amount;
    for (let i = 0; i < next.length && needed; i++) {
      const s = next[i];
      if (!s?.isStackableWith(material)) continue;
      const used = Math.min(needed, s.amount);
      needed -= used;
      if (s.amount === used) next[i] = undefined;
      else {
        const rest = s.clone();
        rest.amount -= used;
        next[i] = rest;
      }
    }
    if (needed) throw new Error("MISSING_INGREDIENTS");
  }
  const item = new ItemStack("minecraft:" + recipe, count);
  const merge = next.findIndex(
    (s) => s?.isStackableWith(item) && s.amount + count <= s.maxAmount
  );
  const dest = merge >= 0 ? merge : next.findIndex((s) => !s);
  if (dest < 0) throw new Error("INVENTORY_FULL");
  if (merge >= 0) item.amount += next[dest]!.amount;
  next[dest] = item;
  // No yield between validation and commit. Write the output last.
  const changed: number[] = [];
  try {
    for (let i = 0; i < next.length; i++) {
      if (i === dest || next[i] === before[i]) continue;
      c.setItem(i, next[i]);
      changed.push(i);
    }
    c.setItem(dest, item);
  } catch (error) {
    for (const slot of changed) c.setItem(slot, before[slot]);
    throw error;
  }
}
