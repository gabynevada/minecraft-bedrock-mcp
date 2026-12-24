/** A small world without a game: what an embodied agent sees in it, and what its commands do. */
type Json = Record<string, unknown>;

/** Numbers from 0 to 1 that only depend on the seed (Mulberry32). */
function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Luck {
  private readonly next: () => number;
  constructor(seed: number) {
    this.next = randomFrom(seed);
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  between(lo: number, hi: number): number {
    return lo + this.next() * (hi - lo);
  }
  whole(lo: number, hi: number): number {
    return Math.floor(this.between(lo, hi + 1));
  }
  pick<T>(from: readonly T[]): T {
    return from[this.whole(0, from.length - 1)]!;
  }
  maybe<T>(p: number, make: () => T): T | undefined {
    return this.chance(p) ? make() : undefined;
  }
  /** A number with one decimal, as the pack sends it. */
  tenth(lo: number, hi: number): number {
    return Math.round(this.between(lo, hi) * 10) / 10;
  }
  /** Milliseconds with a fraction that a double holds exactly, so that no two timers meet. */
  span(lo: number, hi: number): number {
    return (
      this.whole(lo, Math.max(lo, hi - 1)) + (this.whole(1, 1023) | 1) / 1024
    );
  }
}

const MOBS = ["zombie", "husk", "skeleton", "minecraft:zombie", "creeper"];
const PASSIVE = ["cow", "sheep", "villager_v2", "item", "wolf"];
export const NAMES = ["Ann", "Bo b", "ÅSA", "ışık", "Σοφός", "x-9", "Me"];
const SWORDS = ["minecraft:iron_sword", "minecraft:wooden_sword"];
const FOOD = ["minecraft:bread", "minecraft:apple", "minecraft:carrot"];
const GROUND = ["minecraft:grass_block", "minecraft:stone", "minecraft:sand"];
const DOORS = [
  "minecraft:oak_door",
  "minecraft:fence_gate",
  "minecraft:birch_fence_gate",
  "minecraft:iron_door",
  "minecraft:wooden_door",
];
const CONTROLS = [
  "minecraft:lever",
  "minecraft:stone_button",
  "minecraft:chest",
  "minecraft:furnace",
];
const HAZARDS = [
  "minecraft:lava",
  "minecraft:fire",
  "minecraft:magma",
  "minecraft:water",
  "minecraft:cactus",
];
const SAYINGS = [
  "Can someone in my group call out?",
  "I'm here. Look for me nearby.",
  "Please scout for oak.",
  "I see oak near me.",
  'Hello "you" \\ 🐑',
];

export const SCENES = [
  "wilds",
  "oak",
  "workshop",
  "shelter",
  "company",
  "lost",
  "door",
  "village",
  "fight",
  "ambush",
  "duel",
  "trek",
  "pincer",
  "site",
  "wall",
  "mixed",
] as const;
export type Scene = (typeof SCENES)[number];

interface Body {
  type: string;
  name?: string;
  bearing: number;
  distance: number;
  height: number;
}
interface Thing {
  block: string;
  face: string;
  bearing: number;
  distance: number;
  drop: number;
  step?: number;
  open?: boolean;
  clearance?: number;
  turn?: number;
}

const turned = (yaw: number) => ((((yaw + 180) % 360) + 360) % 360) - 180;
const tenth = (n: number) => Math.round(n * 10) / 10;

export class World {
  private yaw = 0;
  private pitch: number;
  private health: number;
  private hunger: number;
  private grounded = true;
  private bodies: Body[] = [];
  private things: Thing[] = [];
  private floor: string;
  private isLevel: boolean;
  private slots = new Map<number, { type: string; count: number }>();
  private selected = 0;
  private events: Json[] = [];
  private cursor: number;
  private wall: number | undefined;
  private moved: number | undefined;
  private state = "completed";
  /** How often things go wrong that a script did not ask for. */
  private trouble: number;
  /** Whether a block was placed where the player still looks. */
  private hasPlaced = false;

  constructor(
    private readonly l: Luck,
    private readonly scene: Scene,
    readonly own = "Me"
  ) {
    this.trouble = l.pick([0, 0.01, 0.03, 0.08, 0.3]);
    this.pitch = l.pick([0, 5, 12, 15, 28, 45, 50, l.tenth(-60, 80)]);
    this.health = l.pick([20, 20, 20, 18, 14, 13, 8, 6, 5, 4, 3]);
    if (scene !== "fight" && scene !== "ambush" && l.chance(0.7))
      this.health = 20;
    this.hunger = l.pick([20, 20, 20, 18, 17, 6]);
    this.floor = l.pick(GROUND);
    this.isLevel = l.chance(0.6);
    this.cursor = l.whole(0, 30);
    for (let i = 0; i < 9; i++)
      if (l.chance(0.25))
        this.slots.set(i, { type: l.pick(GROUND), count: l.whole(1, 64) });
    if (l.chance(0.4)) this.give(l.pick(FOOD), l.whole(1, 4));
    if (l.chance(0.5)) this.give(l.pick(SWORDS), 1);
    if (l.chance(0.15)) this.give("minecraft:cooked_beef", 0);
    if (scene === "site") this.trouble = 0;
    this.setTheScene();
  }

  private give(type: string, count: number): void {
    const held = [...this.slots].find(
      ([, s]) => s.type === type && s.count < 60
    );
    if (held) held[1].count += count;
    else
      for (let slot = this.l.whole(0, 9); slot < 36; slot++)
        if (!this.slots.has(slot)) {
          this.slots.set(slot, { type, count });
          return;
        }
  }
  private body(type: string, lo: number, hi: number, name?: string): void {
    this.bodies.push({
      type,
      ...(name === undefined ? {} : { name }),
      bearing: this.l.between(-180, 180) * (this.l.chance(0.6) ? 0.2 : 1),
      distance: this.l.between(lo, hi),
      height: this.l.pick([0, 0, 1, -8]),
    });
  }
  private thing(block: string, extra: Partial<Thing> = {}): void {
    this.things.push({
      block,
      face: this.l.pick(["Up", "North", "East", "Down", "South"]),
      bearing: this.l.between(-60, 60),
      distance: this.l.between(0.8, 9),
      drop: this.l.between(0, 50),
      ...extra,
    });
  }
  private setTheScene(): void {
    const { l } = this;
    const is = (...scenes: Scene[]) =>
      scenes.includes(this.scene) || (this.scene === "mixed" && l.chance(0.3));
    if (is("oak", "workshop", "shelter") || l.chance(0.1)) {
      for (let i = l.whole(0, 3); i > 0; i--)
        this.thing("minecraft:oak_log", { drop: l.between(-10, 40) });
      if (l.chance(0.5)) this.give("minecraft:oak_log", l.whole(1, 4));
    }
    if (is("workshop")) {
      if (l.chance(0.5)) this.give("minecraft:oak_planks", l.whole(1, 12));
      if (l.chance(0.5)) this.give("minecraft:coal", l.whole(1, 3));
      if (l.chance(0.4)) this.give("minecraft:stick", l.whole(1, 3));
    }
    if (is("shelter")) {
      this.give("minecraft:oak_planks", l.pick([8, 8, 16, 7, 40]));
      if (l.chance(0.7)) {
        this.floor = "minecraft:grass_block";
        this.health = 20;
      }
    }
    if (is("company", "lost", "door")) {
      const near = this.scene === "company";
      for (const name of NAMES.slice(0, l.whole(1, 4)))
        this.body(
          l.pick(["player", "minecraft:player"]),
          near ? 1.5 : 5,
          l.pick([4, 9, 20]),
          name
        );
      if (l.chance(0.1)) this.body("player", 3, 8, NAMES[0]);
      if (this.scene === "lost")
        for (const b of this.bodies) b.bearing = l.between(70, 290);
    }
    if (is("door") || l.chance(0.08))
      this.thing(l.pick(DOORS), {
        face: "North",
        distance: l.between(0.8, 3.6),
        bearing: l.between(-35, 35),
        ...(l.chance(0.85) ? { open: l.chance(0.3) } : {}),
        ...(l.chance(0.6)
          ? { clearance: l.pick([0, 0.2, 0.3, 0.5]), turn: l.tenth(-90, 90) }
          : {}),
        ...(l.chance(0.3)
          ? { clearance: 0.4, turn: l.pick([0, 0.5, 5, -12, 15]) }
          : {}),
        ...(l.chance(0.1) ? { clearance: 0.4 } : {}),
      });
    if (is("door") && l.chance(0.4))
      this.thing("minecraft:oak_door", {
        face: "North",
        distance: l.between(0.8, 2.2),
        bearing: l.between(-15, 15),
        clearance: 0.4,
        ...(l.chance(0.6) ? { turn: l.pick([0, 0.4]) } : {}),
      });
    if (is("village") || l.chance(0.05)) {
      this.thing(l.pick(CONTROLS), { distance: l.between(1, 5) });
      this.body(l.pick(PASSIVE), 1, 7);
      if (l.chance(0.6)) {
        this.bodies.at(-1)!.bearing = l.between(-4, 4);
        this.bodies.at(-1)!.distance = l.between(1, 3);
        this.pitch = 5;
        if (l.chance(0.7)) this.slots.delete(0);
      }
    }
    if (is("fight", "ambush") || l.chance(0.05))
      for (let i = l.whole(1, 3); i > 0; i--)
        this.body(l.pick(MOBS), 2, this.scene === "ambush" ? 12 : 7);
    if (this.scene === "duel") {
      this.isLevel = true;
      this.pitch = 12;
      this.health = l.pick([4, 5, 6]);
      this.slots.set(0, { type: "minecraft:iron_sword", count: 1 });
      this.body("zombie", 2, 3);
    }
    if (this.scene === "site") {
      this.floor = "minecraft:grass_block";
      this.health = this.hunger = 20;
      this.slots.clear();
      this.slots.set(0, { type: "minecraft:oak_planks", count: 16 });
    }
    if (this.scene === "pincer") {
      this.health = 20;
      this.body("zombie", 2.6, 3);
    }
    if (this.scene === "trek") {
      // Someone always walks far ahead on good ground.
      this.isLevel = true;
      this.pitch = 0;
      this.body("player", 12, 12, "Ann");
    }
    if (is("wall") || l.chance(0.08)) this.wall = l.between(-40, 40);
    if (l.chance(0.12)) this.thing(l.pick(HAZARDS));
    if (l.chance(0.1)) this.thing("minecraft:mossy_stone_stairs");
  }

  /** Time goes by: mobs come closer, people walk, someone says something. */
  private live(): void {
    const { l } = this;
    if (this.scene === "duel") {
      // It is always there when the player looks up again.
      const mob = this.bodies[0];
      if (mob && l.chance(0.97))
        Object.assign(mob, {
          bearing: this.pitch < 30 ? this.yaw : turned(this.yaw + 180),
          distance: l.between(1.5, 2.9),
          height: this.pitch - 5,
        });
      return;
    }
    if (this.scene === "trek") {
      Object.assign(this.bodies[0]!, {
        bearing: turned(this.yaw + l.pick([0, 0, 0, 3, 14])),
        distance: l.between(7, 14),
        height: 0,
      });
      return;
    }
    if (this.scene === "pincer" && this.bodies[0]) {
      // One mob is in sight, and blows come from behind.
      Object.assign(this.bodies[0], {
        bearing: turned(this.yaw + l.pick([30, -30, 20])),
        distance: l.between(2.4, 3.2),
      });
      if (l.chance(0.4)) this.hurt("entityAttack", 0);
      return;
    }
    if (["shelter", "site"].includes(this.scene) && l.chance(0.01))
      this.body("zombie", 2, 4);
    for (const b of this.bodies) {
      const isMob = MOBS.includes(b.type);
      b.bearing = turned(b.bearing + l.between(-6, 6));
      b.distance = Math.max(
        0.5,
        b.distance + (isMob ? l.between(-1.2, 0.3) : l.between(-0.6, 0.7))
      );
      if (isMob && b.distance < 2.2 && l.chance(0.4)) {
        this.health = Math.max(0, this.health - l.whole(1, 3));
        this.hurt(b.type === "skeleton" ? "projectile" : "entityAttack");
        b.distance += l.between(0, 3.5);
        this.grounded = l.chance(0.8);
      } else if (l.chance(0.7)) this.grounded = true;
    }
    if (l.chance(0.02)) this.hunger = Math.max(0, this.hunger - 1);
    if (l.chance(0.06))
      this.say(l.pick([...NAMES, "Stranger"]), l.pick(SAYINGS));
    if (this.scene === "ambush" && l.chance(0.08))
      this.body(l.pick(MOBS), 2, 6);
    if (l.chance(0.01)) this.hurt(l.pick(["fall", "entityAttack"]));
    if (l.chance(0.02))
      this.happen({
        kind: l.pick(["block_place", "block_break"]),
        direction: l.pick(["front", "back", "left", "right"]),
      });
    if (l.chance(this.trouble))
      this.wall = l.maybe(0.6, () => l.between(-20, 20));
    if (l.chance(this.trouble)) this.isLevel = !this.isLevel;
  }
  private hurt(cause: string, push?: number): void {
    this.happen({
      kind: "damage",
      amount: this.l.pick([1, 2.5, 3, 0]),
      cause,
      ...(push !== undefined || this.l.chance(0.8)
        ? {
            push_yaw:
              push ??
              this.l.pick([-180, -135, -90, -45, 0, 0, 0, 45, 90, 135, 180]),
          }
        : {}),
    });
  }
  private say(from: string, message: string): void {
    this.happen({ kind: "chat", from, message });
  }
  private happen(what: Json): void {
    this.events.push({ id: ++this.cursor, ...what });
    if (this.events.length > 12) this.events.shift();
  }

  /** What `observe` answers, with members that no controller may pass on. */
  look(): Json {
    this.live();
    const { l } = this;
    const people = this.bodies
      .map((b) => ({ ...b, yaw: turned(b.bearing - this.yaw) }))
      .filter((b) => Math.abs(b.yaw) < 55 && b.distance < 32);
    const visible = people.map((b) => ({
      type: b.type,
      ...(b.name === undefined ? {} : { name: b.name }),
      distance: tenth(b.distance),
      yaw: tenth(b.yaw),
      ...(l.chance(0.95) ? { pitch: tenth(b.height + 5 - this.pitch) } : {}),
      id: "secret",
    }));
    const aimed = people.find(
      (b) =>
        Math.abs(b.yaw) < 60 / (b.distance + 4) &&
        Math.abs(b.height + 5 - this.pitch) < 16
    );
    const blocks: Json[] = this.things
      .map((t) => ({ ...t, yaw: turned(t.bearing - this.yaw) }))
      .filter((t) => Math.abs(t.yaw) < 60)
      .map((t) => this.block(t, t.yaw));
    const hasWall =
      this.wall !== undefined && Math.abs(turned(this.wall - this.yaw)) < 25;
    const wallAt = tenth(l.between(0.7, 1.6));
    if (hasWall)
      blocks.push({
        block: "minecraft:stone_bricks",
        face: l.pick(["North", "East"]),
        distance: wallAt,
        yaw: l.tenth(-9, 9),
        pitch: tenth(l.between(0, 30) - this.pitch),
      });
    if (this.pitch > -10 || l.chance(0.3))
      for (let i = l.whole(1, 4); i > 0; i--) {
        const distance = l.tenth(1.2, 5);
        blocks.push({
          block: this.floor,
          face: l.chance(0.93) ? "Up" : l.pick(["North", "Down"]),
          ...(l.chance(0.95)
            ? {
                step_height: this.isLevel
                  ? 0
                  : l.pick([0, 0.5, 0.6, 1, -0.5, -0.8, -1, -3]),
              }
            : {}),
          distance,
          yaw: l.tenth(-30, 30),
          pitch: tenth(
            (Math.atan2(1.6, distance) * 180) / Math.PI - this.pitch
          ),
        });
      }
    if (l.chance(0.3)) blocks.reverse();
    return {
      name: this.own,
      lifecycle: "alive",
      position: [1, 2, 3],
      ...(l.chance(0.99) ? { health: this.health } : {}),
      ...(l.chance(0.98) ? { hunger: this.hunger } : {}),
      pitch: this.pitch,
      ...(l.chance(0.99) ? { on_ground: this.grounded } : {}),
      ...(l.chance(0.9)
        ? { level_walk_ahead: this.isLevel && !hasWall && this.pitch < 60 }
        : {}),
      ...(l.chance(0.9)
        ? {
            visible_floor_ahead:
              this.isLevel && !hasWall
                ? Array.from({ length: l.whole(1, 5) }, () => this.floor)
                : l.chance(0.5)
                  ? []
                  : [l.pick(["minecraft:ice", "minecraft:lava", this.floor])],
          }
        : {}),
      ...(l.chance(0.3) ? { shield_equipped: l.chance(0.7) } : {}),
      action: l.chance(0.1)
        ? null
        : {
            id: "a",
            state: this.state,
            ...(this.moved === undefined ? {} : { moved: this.moved }),
          },
      crosshair: this.crosshair(hasWall ? wallAt : undefined, blocks),
      crosshair_entity: aimed
        ? {
            type: aimed.type.replace("minecraft:player", "player"),
            distance: tenth(aimed.distance),
            in_reach: aimed.distance <= 3.2,
          }
        : null,
      blocks,
      visible,
      events: structuredClone(this.events),
      cursor: this.cursor,
      inventory: {
        selected_slot: this.selected,
        slots: [...this.slots]
          .sort(([a], [b]) => a - b)
          .map(([slot, s]) => ({ slot, type: s.type, count: s.count })),
      },
    };
  }

  private block(t: Thing, yaw: number): Json {
    return {
      block: t.block,
      face: t.face,
      ...(t.face === "Up" ? { step_height: this.l.pick([0, 0.5, 1]) } : {}),
      ...(t.open === undefined ? {} : { open: t.open }),
      ...(t.clearance === undefined ? {} : { panel_clearance: t.clearance }),
      ...(t.turn === undefined ? {} : { panel_turn: t.turn }),
      distance: tenth(t.distance),
      yaw: tenth(yaw),
      pitch: tenth(t.drop - this.pitch),
    };
  }

  private crosshair(wall: number | undefined, blocks: Json[]): Json | null {
    const { l } = this;
    const ahead = this.things.find(
      (t) =>
        Math.abs(turned(t.bearing - this.yaw)) < 6 &&
        Math.abs(t.drop - this.pitch) < 14 &&
        t.distance < 6
    );
    if (ahead && l.chance(0.9))
      return {
        ...this.block(ahead, 0.4),
        pitch: 0.2,
        in_range: ahead.distance < 4.5,
      };
    if (wall !== undefined)
      return {
        block: "minecraft:stone_bricks",
        face: "North",
        distance: wall,
        yaw: 0,
        pitch: 0,
        in_range: true,
      };
    if (["shelter", "site"].includes(this.scene) && l.chance(0.99)) {
      const ground = Math.abs(this.pitch - 52) < 1 && !this.hasPlaced;
      const top = Math.abs(this.pitch - 26) < 1;
      return {
        block: ground ? this.floor : "minecraft:oak_planks",
        face: ground || top ? "Up" : "North",
        distance: 2.1,
        yaw: 0,
        pitch: 0,
        in_range: true,
      };
    }
    if (this.pitch < 8 || l.chance(0.05)) return null;
    const distance = tenth(1.6 / Math.sin((this.pitch * Math.PI) / 180));
    if (l.chance(0.1) && blocks.length > 0)
      return { ...l.pick(blocks), in_range: distance < 4.5 };
    return {
      block: this.floor,
      face: "Up",
      ...(l.chance(0.95)
        ? { step_height: this.isLevel ? 0 : l.pick([0, 0.5, -0.05, 1]) }
        : {}),
      distance,
      yaw: 0,
      pitch: 0,
      in_range: distance < 4.5,
    };
  }

  /** What the player tool answers, with a new view where one was asked for. */
  act(tool: string, args: Json): Json {
    const { l } = this;
    const refuse = (message: string) => ({ success: false, message });
    this.moved = undefined;
    this.state = "completed";
    if (l.chance(this.trouble))
      return l.pick([
        refuse(l.pick(["ACTION_REJECTED", "NO_TARGET", "OUT_OF_REACH"])),
        refuse(l.pick(["CHAT_COOLDOWN", "NO_ITEM", "MINE_REJECTED"])),
        { success: true, data: { action: { state: "failed" } } },
        { success: true, data: { action: { state: "cancelled", moved: 0.4 } } },
        refuse(l.pick(["DEAD", "NOT_JOINED", "SOMETHING_ELSE"])),
        { success: false, outcome: "unknown", message: "TIMEOUT" },
        { success: true, data: { action: { state: "running" } } },
        { success: true, data: { action: null } },
      ]);
    const n = (name: string) => args[name] as number;
    const ahead = (b: { bearing: number }) =>
      Math.abs(turned(b.bearing - this.yaw)) < 90;
    switch (tool) {
      case "look":
        this.yaw = turned(this.yaw + n("yaw"));
        this.pitch = Math.max(-90, Math.min(90, this.pitch + n("pitch")));
        this.pitch = Math.round(this.pitch * 100) / 100;
        this.hasPlaced = false;
        if (l.chance(0.1) && Math.abs(this.pitch) < 89)
          this.pitch = tenth(this.pitch + l.between(-0.4, 0.4));
        break;
      case "move": {
        const step =
          (n("duration_ms") / 1000) * (args["gait"] === "sprint" ? 5 : 3);
        const isBlocked = this.wall !== undefined && l.chance(0.7);
        this.moved = isBlocked ? l.pick([0, 0.1, 0.15]) : tenth(step);
        if (l.chance(0.05)) this.moved = undefined;
        for (const b of [...this.bodies, ...this.things])
          b.distance = Math.max(0.6, b.distance + (ahead(b) ? -step : step));
        if (!isBlocked && l.chance(0.3)) this.wall = undefined;
        if (l.chance(0.2)) this.pitch = 0;
        break;
      }
      case "jump":
        this.grounded = l.chance(0.9);
        break;
      case "equip": {
        const from = n("slot");
        const to =
          (args["hotbar_slot"] as number | undefined) ?? Math.min(from, 8);
        const [a, b] = [this.slots.get(from), this.slots.get(to)];
        if (from !== to) {
          if (a) this.slots.set(to, a);
          else this.slots.delete(to);
          if (b) this.slots.set(from, b);
          else this.slots.delete(from);
        }
        if (l.chance(0.97)) this.selected = to;
        break;
      }
      case "craft": {
        const recipe = args["recipe"] as string;
        const uses: Record<string, [string, number, number][]> = {
          oak_planks: [["minecraft:oak_log", 1, 4]],
          stick: [["minecraft:oak_planks", 2, 4]],
          crafting_table: [["minecraft:oak_planks", 4, 1]],
          torch: [
            ["minecraft:coal", 1, 4],
            ["minecraft:stick", 1, 0],
          ],
        };
        for (const [type, count] of uses[recipe]!) this.take(type, count);
        if (l.chance(0.95))
          this.give("minecraft:" + recipe, uses[recipe]![0]![2]);
        break;
      }
      case "place":
        if (l.chance(0.99)) this.take("minecraft:oak_planks", 1);
        this.hasPlaced = true;
        break;
      case "mine": {
        const log = this.things.findIndex(
          (t) => t.block === "minecraft:oak_log"
        );
        if (log >= 0 && l.chance(0.8)) {
          this.things.splice(log, 1);
          if (l.chance(0.8)) this.give("minecraft:oak_log", 1);
        }
        break;
      }
      case "use":
        if (l.chance(0.9)) this.hunger = Math.min(20, this.hunger + 5);
        this.take(this.slots.get(this.selected)?.type ?? "", 1);
        break;
      case "attack": {
        const mob = this.bodies.findIndex((b) =>
          b.type.endsWith(String(args["if_mob"]))
        );
        if (mob < 0 || l.chance(0.1))
          return refuse(l.pick(["NO_TARGET", "ACTION_REJECTED"]));
        if (l.chance(0.3)) this.bodies.splice(mob, 1);
        else {
          this.bodies[mob]!.distance += l.between(0, 3.5);
          this.bodies[mob]!.height = l.pick([0, 14, -9, 20]);
        }
        break;
      }
      case "interact": {
        const at = this.things.find((t) => t.block === args["if_block"]);
        if (at && at.open !== undefined) at.open = l.chance(0.95);
        break;
      }
      case "chat":
        if (l.chance(0.2)) this.say(l.pick(NAMES), l.pick(SAYINGS));
        break;
      case "wait":
        this.live();
    }
    const data: Json = {
      action: {
        id: "b",
        state: "completed",
        ...(this.moved === undefined ? {} : { moved: this.moved }),
      },
    };
    if (args["observe_after"] === true && l.chance(0.85)) {
      data["observation"] = l.chance(0.97) ? this.look() : { broken: true };
      if (l.chance(0.8))
        data["observation_after_ms"] = l.pick([
          0,
          20,
          300,
          5000,
          l.whole(0, 900),
        ]);
    }
    return { success: true, data };
  }
  private take(type: string, count: number): void {
    for (const [slot, s] of this.slots)
      if (s.type === type) {
        s.count -= count;
        if (s.count <= 0) this.slots.delete(slot);
        return;
      }
  }
}

/** Changes something in a value, mostly numbers and members, as a pack with a bug might. */
export function spoil(l: Luck, value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length === 0 || l.chance(0.1))
      return l.pick<unknown>([null, {}, [null], [...(value as unknown[]), 1]]);
    const at = l.whole(0, value.length - 1);
    if (l.chance(0.1)) return value.filter((_, i) => i !== at);
    return value.map((v: unknown, i) => (i === at ? spoil(l, v) : v));
  }
  if (value !== null && typeof value === "object") {
    const names = Object.keys(value);
    if (names.length === 0) return l.pick<unknown>([null, { a: 1 }, 3]);
    const name = l.pick(names);
    const { [name]: old, ...rest } = value as Json;
    if (l.chance(0.12)) return rest;
    if (l.chance(0.05)) return { ...rest, [name]: null };
    return { ...(value as Json), [name]: spoil(l, old) };
  }
  if (typeof value === "number")
    return l.pick<unknown>([
      value,
      -value,
      value + 0.1,
      0,
      -1,
      0.5,
      45,
      90,
      91,
      180,
      180.0000001,
      1e300,
      9007199254740992,
      String(value),
      null,
      value * 2,
    ]);
  if (typeof value === "string")
    return l.pick<unknown>([
      "",
      "Up",
      "player",
      "minecraft:oak_door",
      "x".repeat(l.pick([48, 49, 128, 129, 160, 161])),
      "🐑".repeat(160),
      0,
      null,
      "failed",
      "running",
      "dead",
      true,
    ]);
  return l.pick<unknown>([true, false, null, 1, "true"]);
}

/** A picture that has only what is checked: its start, its size and its end. */
export const PNG = (
  width: number,
  height: number,
  filler = 40,
  tail = "0000000049454e44ae426082"
): string => {
  const side = (n: number) => n.toString(16).padStart(8, "0");
  return Buffer.from(
    `89504e470d0a1a0a0000000d49484452${side(width)}${side(height)}0802000000${"00".repeat(filler)}${tail}`,
    "hex"
  ).toString("base64");
};
export const PICTURES = [
  PNG(320, 320),
  PNG(1568, 280),
  PNG(279, 300),
  PNG(300, 1569),
  PNG(300, 300, 40, "0000000049454e44ae426083"),
  "bm90IGEgcGljdHVyZQ==",
  "",
];
