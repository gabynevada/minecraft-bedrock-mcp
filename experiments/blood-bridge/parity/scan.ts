/**
 * Compares `scan` with `action: "inspect"` in the Blood and TypeScript bridges.
 *
 *     blood build -o /tmp/blood-bridge
 *     bun experiments/blood-bridge/parity/scan.ts /tmp/blood-bridge [--seed=1] [--random=300]
 *
 * `--parts=4 --part=0` runs a quarter of the cases, so that four copies can run at once.
 *
 * Each bridge has its own fake pack in front of an identical fake world. Every
 * case sends both the same arguments and compares `success`, `message` and
 * `data`, and what the two packs were asked to do. Exits 1 on any mismatch.
 */
import { decodePng } from "./harness.js";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  regionLocation,
  RegionPalette,
  regionScanLayout,
  regionSelection,
} from "../../../behavior-pack/src/region-scan.js";
import { MinecraftPackMCPServer } from "../../../src/server-pack.js";
import type { Task, TaskResult } from "../../../src/transport/pack-bridge.js";
import {
  canProbeUniform,
  SCAN_LIMITS,
} from "../../../src/utils/constants/scan-limits.js";
import { FakePack } from "../../../tests/helpers/fake-pack.js";
import {
  FakeWorld,
  type FakeEntityState,
} from "../../../tests/helpers/fake-world.js";
import {
  McpTestClient,
  type ToolCallOutcome,
} from "../../../tests/helpers/mcp-client.js";

const TOKEN = "scan-parity-token";

// --- Known differences -------------------------------------------------------

/** Every way in which the bridges are meant to differ. Each one is checked:
 * when a difference is no longer there, the comparison fails. */
const DIFFERENCES = {
  snapshot:
    "Blood keeps no snapshots, so it names no snapshot_id or expires_at that a caller could try to use.",
  early:
    "Blood checks cut_y before it reads, not after, so a bad cut costs no reads.",
  delivery:
    "The TypeScript bridge moves a result over 32 KB to an MCP resource. Blood has no resources and returns it in full.",
  unsupported:
    "Blood refuses survey, validate_site, snapshot_id and plans, and says so. Its schema does not offer them.",
} as const;
type Difference = keyof typeof DIFFERENCES;

// --- Worlds ------------------------------------------------------------------

type States = Record<string, string | number | boolean>;
interface Block {
  block: string;
  states: States;
}
interface Point {
  x: number;
  y: number;
  z: number;
}
interface Bounds {
  min: Point;
  max: Point;
}
type BlockQuery = Extract<Task, { type: "blockQueryOp" }>;

/** What both worlds hold during one case. */
interface Scene {
  block?: (x: number, y: number, z: number) => Block;
  /** Cells that need a ticking area before they can be read. */
  unloaded?: (x: number, y: number, z: number) => boolean;
  /** `loaded` probes that still say no after the area was added. */
  slowness?: number;
  /** Cells that stay unreadable whatever happens. */
  unreadable?: (x: number, y: number, z: number) => boolean;
  refuseAreas?: boolean;
  entities?: FakeEntityState[];
  /** Replaces the answer to the nth task (from 1) of its kind and offset. */
  tamper?: (
    task: BlockQuery,
    nth: number,
    answer: TaskResult
  ) => TaskResult | undefined;
  /** Runs before a task of any type. */
  before?: (task: Task, world: ScanWorld) => void;
}

const air: Block = { block: "minecraft:air", states: {} };
const block = (id: string, states: States = {}): Block => ({
  block: `minecraft:${id}`,
  states,
});
const inside = (b: Bounds, x: number, y: number, z: number) =>
  x >= b.min.x &&
  x <= b.max.x &&
  y >= b.min.y &&
  y <= b.max.y &&
  z >= b.min.z &&
  z <= b.max.z;
const ok = (id: string, data: unknown): TaskResult => ({
  id,
  statusCode: 0,
  statusMessage: "",
  data,
});
const refused = (id: string): TaskResult => ({
  id,
  statusCode: -1,
  statusMessage: "refused by the test",
});

class ScanWorld extends FakeWorld {
  scene: Scene = {};
  /** Ticking areas that are there now, and every name that ever was. */
  readonly areas = new Map<string, Bounds>();
  added = 0;
  private probes = 0;
  private readonly seen = new Map<string, number>();
  stop: (() => void) | undefined;

  enter(scene: Scene): void {
    this.scene = scene;
    this.entities = structuredClone(scene.entities ?? []);
    this.areas.clear();
    this.seen.clear();
    this.added = 0;
    this.probes = 0;
    this.stop = undefined;
  }

  override getBlockDirect(x: number, y: number, z: number): Block {
    return this.scene.block?.(x, y, z) ?? air;
  }

  private read(p: Point): Block | null {
    if (this.scene.unreadable?.(p.x, p.y, p.z)) return null;
    if (this.scene.unloaded?.(p.x, p.y, p.z)) {
      const held =
        this.probes > (this.scene.slowness ?? 0) &&
        [...this.areas.values()].some((b) => inside(b, p.x, p.y, p.z));
      if (!held) return null;
    }
    return this.getBlockDirect(p.x, p.y, p.z);
  }

  override executeTask(task: Task): TaskResult {
    this.scene.before?.(task, this);
    if (task.type === "cmd") {
      const [name, verb, ...rest] = task.cmd.split(" ");
      if (name !== "tickingarea") return super.executeTask(task);
      if (verb === "remove")
        return this.areas.delete(rest[0]!)
          ? ok(task.id, { successCount: 1 })
          : refused(task.id);
      if (this.scene.refuseAreas) return refused(task.id);
      const n = rest.slice(0, 6).map(Number);
      assert(n.length === 6 && n.every(Number.isSafeInteger), task.cmd);
      this.areas.set(rest[6]!, {
        min: { x: n[0]!, y: n[1]!, z: n[2]! },
        max: { x: n[3]!, y: n[4]!, z: n[5]! },
      });
      this.added++;
      return ok(task.id, { successCount: 1 });
    }
    if (task.type !== "blockQueryOp") return super.executeTask(task);
    const key = `${task.op}:${task.offset ?? ""}`;
    const nth = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, nth);
    const answer = this.query(task);
    return this.scene.tamper?.(task, nth, answer) ?? answer;
  }

  private query(task: BlockQuery): TaskResult {
    if (task.op === "loaded") {
      this.probes++;
      const b = { min: task.from!, max: task.to! };
      return ok(task.id, {
        loaded:
          this.probes > (this.scene.slowness ?? 0) &&
          [b.min, b.max].every((p) => this.read(p) !== null),
      });
    }
    if (task.op === "scan")
      return ok(task.id, {
        blocks: task.locations!.map((p) => {
          const found = this.read(p);
          return {
            ...p,
            block: found?.block ?? null,
            states: found?.states ?? {},
            loaded: found !== null,
          };
        }),
      });
    if (task.op !== "scan_region") return super.executeTask(task);
    const layout = regionScanLayout(
      task.from,
      task.to,
      task.offset,
      task.count
    );
    const wanted = regionSelection(layout.count, task.ranges);
    if (task.probeUniform) {
      const whole = this.whole(task);
      if (whole) return ok(task.id, whole);
    }
    const result = new RegionPalette();
    for (let i = 0; i < (wanted?.length ?? layout.count); i++)
      result.add(this.read(regionLocation(layout, wanted?.[i] ?? i)));
    return ok(task.id, {
      offset: layout.offset,
      count: layout.count,
      ...(task.ranges ? { ranges: task.ranges } : {}),
      palette: result.palette,
      indices: result.indices,
    });
  }

  /** The pack's answer for a whole box, as in `compactRegion` of the pack. */
  private whole(task: BlockQuery): unknown {
    const { from, to } = task as { from: Point; to: Point };
    const count =
      (to.x - from.x + 1) * (to.y - from.y + 1) * (to.z - from.z + 1);
    if (!canProbeUniform(from, to, count)) return;
    const layout = regionScanLayout(from, to, 0, 1);
    const cells = Array.from({ length: count }, (_, i) =>
      this.read(regionLocation(layout, i))
    );
    if (cells.includes(null)) return;
    const same = (a: Block, b: Block) =>
      a.block === b.block && isDeepStrictEqual(a.states, b.states);
    const at = (p: Point) =>
      cells[
        p.x -
          from.x +
          (to.x - from.x + 1) *
            (p.z - from.z + (to.z - from.z + 1) * (p.y - from.y))
      ]!;
    let base = cells[0]!;
    if (task.probeSparse) {
      base = at({
        x: Math.floor((from.x + to.x) / 2),
        y: Math.floor((from.y + to.y) / 2),
        z: Math.floor((from.z + to.z) / 2),
      });
      if (!same(base, cells[0]!)) base = cells[count - 1]!;
    }
    const exceptions = cells.flatMap((c, i) =>
      same(c!, base) ? [] : [[i, c!] as [number, Block]]
    );
    if (!exceptions.length) return { offset: 0, count, uniform: base };
    if (
      task.probeSparse &&
      exceptions.length <= SCAN_LIMITS.MAX_REGION_EXCEPTIONS
    )
      return { offset: 0, count, base, exceptions };
    return;
  }
}

// --- Bridges -----------------------------------------------------------------

/** The capabilities that each fake pack registers with, on top of its own. */
const capabilities = new Map<string, Record<string, boolean>>();
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const extra = capabilities.get(url.replace(/\/api\/hello$/, ""));
    if (!extra || typeof init?.body !== "string") return realFetch(input, init);
    const hello = JSON.parse(init.body) as {
      capabilities: Record<string, boolean>;
    };
    Object.assign(hello.capabilities, extra);
    return realFetch(input, { ...init, body: JSON.stringify(hello) });
  },
  realFetch
);

async function freePorts(count: number): Promise<number[]> {
  // Hold every probe open together so the ports differ.
  const probes = Array.from({ length: count }, () => createServer());
  const ports = await Promise.all(
    probes.map(
      (probe) =>
        new Promise<number>((done, fail) => {
          probe.once("error", fail);
          probe.listen(0, "127.0.0.1", () => {
            const address = probe.address();
            assert(address && typeof address === "object");
            done(address.port);
          });
        })
    )
  );
  await Promise.all(
    probes.map((probe) => new Promise((done) => probe.close(done)))
  );
  return ports;
}

interface Side {
  world: ScanWorld;
  pack: FakePack;
  client: McpTestClient;
  packUrl: string;
}

async function connect(packPort: number, mcpPort: number): Promise<Side> {
  const packUrl = `http://127.0.0.1:${packPort}`;
  for (let i = 0; ; i++) {
    const up = await realFetch(`${packUrl}/api/status`).then(
      (r) => r.ok,
      () => false
    );
    if (up) break;
    assert(i < 200, `No bridge at ${packUrl}`);
    await Bun.sleep(25);
  }
  const world = new ScanWorld();
  capabilities.set(packUrl, { sparseRegions: true });
  const pack = new FakePack({ baseUrl: packUrl, world, pollIntervalMs: 2 });
  await pack.start();
  const client = new McpTestClient(`http://127.0.0.1:${mcpPort}`, TOKEN);
  await client.connect();
  return { world, pack, client, packUrl };
}

// --- Comparison --------------------------------------------------------------

interface Case {
  name: string;
  args: unknown;
  scene?: Scene;
  /** Changes to the pack's capabilities for this case. */
  pack?: Record<string, boolean>;
  /** Blood's own answer, where the TypeScript bridge does more. */
  only?: { difference: Difference; blood: string };
  /** The bridge must fail with this message, so that the case tests what it says. */
  fails?: string;
  /** Blood asks the pack for nothing, because it sees the mistake first. */
  early?: true;
  /** The TypeScript bridge moves this result out of its answer. */
  oversized?: true;
}

interface Result {
  success: boolean | undefined;
  message: string;
  data: unknown;
  /** The size and a hash of the pixels of each picture. */
  images: string[];
}

let compared = 0;
const used = new Map<Difference, number>();
const note = (d: Difference) => used.set(d, (used.get(d) ?? 0) + 1);
const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;

function fingerprint(image: { data: string; mimeType: string }): string {
  assert.equal(image.mimeType, "image/png");
  const { width, height, pixels } = decodePng(
    Buffer.from(image.data, "base64")
  );
  return `${width}x${height} ${Bun.hash(pixels)}`;
}

function read(call: ToolCallOutcome): Result {
  const structured = call.raw.result?.["structuredContent"] as
    | { success: boolean; message?: string; data?: unknown }
    | undefined;
  if (!structured)
    return {
      success: undefined,
      message: call.text,
      data: undefined,
      images: call.images.map(fingerprint),
    };
  // The text must repeat the structured result.
  assert.deepEqual(JSON.parse(call.text), structured);
  assert.equal(call.isError, !structured.success);
  return {
    success: structured.success,
    message: structured.message ?? "",
    data: structured.data,
    images: call.images.map(fingerprint),
  };
}

/** Checks the times of a result against each other and takes them out. */
function withoutTimes(result: Result): Result {
  const data = result.data as
    | { capture: { startedAt: number; completedAt: number } }
    | undefined;
  if (!data) return result;
  const { startedAt, completedAt } = data.capture;
  assert(Math.abs(Date.now() - completedAt) < 60_000 && startedAt > 0);
  assert(startedAt <= completedAt, "capture runs backwards");
  assert.deepEqual(result.message.match(TIME), [
    new Date(startedAt).toISOString(),
    new Date(completedAt).toISOString(),
  ]);
  return {
    ...result,
    message: result.message.replaceAll(TIME, "TIME"),
    data: { ...data, capture: "TIME" },
  };
}

/** Takes the snapshot out of a TypeScript result. It must have been there. */
function withoutSnapshot(result: Result): Result {
  if (!result.data) return result;
  const { snapshot_id, expires_at, ...data } = result.data as {
    snapshot_id: string;
    expires_at: number;
  };
  assert(typeof expires_at === "number");
  const sentence = `Snapshot: ${snapshot_id}. `;
  assert(result.message.includes(sentence), "no snapshot in the message");
  note("snapshot");
  return { ...result, data, message: result.message.replace(sentence, "") };
}

/** What the pack was asked, without IDs and in a fixed order: the order of
 * reads in flight together is not part of the contract. */
function requests(side: Side): string[] {
  return (
    side.pack.tasksSeen
      // The TypeScript bridge greets a pack that reconnects.
      .filter((task) => task.type !== "cmd" || !task.cmd.startsWith("say "))
      .map((task) => {
        const { id: _, ...rest } = task;
        if (rest.type === "cmd")
          rest.cmd = rest.cmd.replace(/mcprd_\w+/, "AREA");
        return JSON.stringify(
          Object.fromEntries(
            Object.entries(rest).sort(([a], [b]) => a.localeCompare(b))
          )
        );
      })
      .sort()
  );
}

async function run(side: Side, test: Case): Promise<Result> {
  await side.pack.drain();
  side.world.enter(test.scene ?? {});
  side.pack.clearLog();
  side.world.stop = () => void side.pack.stop();
  const result = read(
    await side.client.callTool("scan", test.args as Record<string, unknown>)
  );
  return result;
}

let currentPack = "";
async function setPack(sides: Side[], change: Record<string, boolean> = {}) {
  const wanted = { sparseRegions: true, ...change };
  const key = JSON.stringify(wanted);
  if (key === currentPack) return;
  for (const side of sides) {
    await side.pack.stop();
    capabilities.set(side.packUrl, wanted);
    side.world.enter({});
    await side.pack.start();
  }
  currentPack = key;
}

async function compare(ts: Side, blood: Side, test: Case): Promise<string[]> {
  await setPack([ts, blood], test.pack);
  const problems: string[] = [];
  const check = (what: string, got: unknown, want: unknown) => {
    if (!isDeepStrictEqual(got, want))
      problems.push(
        `${what}\n    TypeScript ${JSON.stringify(want)}\n    Blood      ${JSON.stringify(got)}`
      );
  };
  let [want, got] = await Promise.all([run(ts, test), run(blood, test)]);
  if (test.only) {
    note(test.only.difference);
    check("message", got.message, test.only.blood);
    if (want.message === got.message) problems.push("no difference is left");
    return problems;
  }
  if (test.oversized) {
    note("delivery");
    check("moved data", want.data, undefined);
    // It keeps the start of the message, up to 2048 characters.
    const start = (m: string) =>
      m.replace(/Snapshot: [\w-]+\. /, "").replaceAll(TIME, "TIME");
    const kept = start(want.message).slice(0, 1900);
    check("message", start(got.message).slice(0, 1900), kept);
    assert(kept.length === 1900 && got.data !== undefined);
    return problems;
  }
  if (test.fails !== undefined)
    check("expected failure", want.message, test.fails);
  want = withoutSnapshot(withoutTimes(want));
  got = withoutTimes(got);
  check("images", got.images, want.images);
  compared += want.images.length;
  check("success", got.success, want.success);
  check("message", got.message, want.message);
  check("data", got.data, want.data);
  if (test.early) {
    note("early");
    check("pack requests", requests(blood), []);
    assert(requests(ts).length > 0, "no difference is left");
  } else check("pack requests", requests(blood), requests(ts));
  for (const [name, side] of [
    ["TypeScript", ts],
    ["Blood", blood],
  ] as const) {
    const { world, pack } = side;
    if (test.scene?.before === undefined && world.areas.size)
      problems.push(`${name} left ${world.areas.size} ticking areas`);
    // A case that stopped its pack needs it again.
    await pack.stop();
    world.enter({});
    if (test.scene?.before) currentPack = "";
    else await pack.start();
  }
  check("ticking areas", blood.world.added, ts.world.added);
  return problems;
}

// --- Cases -------------------------------------------------------------------

const p = (x: number, y: number, z: number): Point => ({ x, y, z });
const box = (a: Point, b: Point): Bounds => ({ min: a, max: b });
const text = (bounds: unknown, render: Record<string, unknown> = {}) => ({
  action: "inspect",
  bounds,
  render: { format: "text", ...render },
});
const small = box(p(0, 60, 0), p(7, 66, 7));
const cube16 = box(p(0, 60, 0), p(15, 75, 15));
const cube24 = box(p(0, 60, 0), p(23, 83, 23));
const cube32 = box(p(-16, 60, -16), p(15, 91, 15));

/** A house with a door, windows, a slab roof and a lamp, on grass. */
function house(x: number, y: number, z: number): Block {
  if (y < 60) return block("dirt");
  if (y === 60) return block("grass_block");
  if (x < 1 || x > 6 || z < 1 || z > 6 || y > 65) return air;
  if (y === 65)
    return block("oak_slab", { "minecraft:vertical_half": "bottom" });
  const wall = x === 1 || x === 6 || z === 1 || z === 6;
  if (!wall) return x === 3 && z === 3 && y === 64 ? block("lantern") : air;
  if (z === 1 && x === 3 && y < 63)
    return block("wooden_door", { upper_block_bit: y === 62, direction: 1 });
  if (y === 63 && (x === 3 || z === 3)) return block("glass_pane");
  return block((x + z) % 2 ? "oak_planks" : "cobblestone");
}
const checker = (x: number, y: number, z: number) =>
  (x + y + z) & 1 ? block("stone") : block("sand");
const stone = () => block("stone");
/** Thirteen materials, some with the same count, and states that do not matter. */
const many = (x: number, y: number, z: number): Block => {
  const names =
    "stone dirt sand glass oak_log torch bricks clay ice mud tuff calcite gravel".split(
      " "
    );
  const i = (x * 7 + y * 3 + z * 5) % 17;
  return i < names.length ? block(names[i]!, { age: (x + z) % 3 }) : air;
};

let entityId = 0;
function entity(
  typeId: string,
  location: Point,
  extra: Partial<FakeEntityState> = {}
): FakeEntityState {
  return {
    id: `e${++entityId}`,
    typeId,
    location,
    nameTag: "",
    tags: [],
    ...extra,
  };
}
const crowd = (count: number, kinds: number) =>
  Array.from({ length: count }, (_, i) =>
    entity(`minecraft:kind_${i % kinds}`, p((i % 8) + 0.5, 61, (i >> 3) % 8))
  );

const farAway = box(p(5000, 60, 5000), p(5015, 75, 5015));
const isFar = (x: number) => x >= 4000;
const unsupported = (blood: string): Case["only"] => ({
  difference: "unsupported",
  blood: `Input validation error: Invalid arguments for tool scan: ${blood}`,
});
const inspects = "action: this experiment supports inspect";

/** Breaks the connection the first time that `when` holds. */
const breakOn = (
  how: "stop" | "crash",
  when: (task: Task) => boolean
): Scene["before"] => {
  const done = new Set<ScanWorld>();
  return (task, world) => {
    if (done.has(world) || !when(task)) return;
    done.add(world);
    if (how === "stop") world.stop?.();
    else throw new Error("The test broke this pack");
  };
};
const isSlice = (offset: number) => (task: Task) =>
  task.type === "blockQueryOp" &&
  task.op === "scan_region" &&
  task.offset === offset;

type RegionData = {
  offset: number;
  count: number;
  palette: unknown[];
  indices: unknown[];
  uniform?: Block;
  base?: Block;
  exceptions?: Array<[number, unknown]>;
};
/** Changes the data of the first answer to one slice. */
const spoil =
  (offset: number, change: (data: RegionData) => unknown): Scene["tamper"] =>
  (task, nth, answer) => {
    if (task.op !== "scan_region" || task.offset !== offset || nth > 1) return;
    const data = structuredClone(answer.data) as RegionData;
    return { ...answer, data: change(data) ?? data };
  };

const worlds: Case[] = [
  { name: "house", args: text(small), scene: { block: house } },
  {
    name: "house, cut",
    args: text(small, { cut_y: 62 }),
    scene: { block: house },
  },
  {
    name: "one cell",
    args: text(box(p(3, 61, 1), p(3, 61, 1))),
    scene: { block: house },
  },
  { name: "one cell of air", args: text(box(p(0, 90, 0), p(0, 90, 0))) },
  {
    name: "corners in any order",
    args: text(box(p(7, 60, 7), p(0, 66, 0))),
    scene: { block: house },
  },
  {
    name: "world corners",
    args: text(box(p(-30000000, -64, 29999999), p(-29999999, -63, 30000000))),
    scene: { block: stone },
  },
  {
    name: "whole height",
    args: text(box(p(-1, -64, -1), p(0, 319, 0))),
    scene: { block: house },
  },
  { name: "uniform air", args: text(cube24) },
  { name: "uniform stone", args: text(cube32), scene: { block: stone } },
  {
    name: "uniform with states",
    args: text(cube24),
    scene: {
      block: () => block("oak_log", { pillar_axis: "y", stripped_bit: false }),
    },
  },
  {
    name: "sparse",
    args: text(cube32),
    scene: {
      block: (x, y, z) => (x === 3 && z === 3 && y < 70 ? block("glass") : air),
    },
  },
  {
    name: "64 exceptions",
    args: text(cube24),
    scene: {
      block: (x, y, z) =>
        z === 0 && y < 68 && x < 8 ? many(x, y, z + 1) : stone(),
    },
  },
  {
    name: "65 exceptions",
    args: text(cube24),
    scene: {
      block: (x, y, z) =>
        (z === 0 && y < 68 && x < 8) || (x === 9 && y === 61 && z === 9)
          ? block("bricks")
          : air,
    },
  },
  { name: "mixed, largest box", args: text(cube32), scene: { block: checker } },
  {
    name: "flat largest box",
    args: text(box(p(0, 60, 0), p(255, 60, 127))),
    scene: { block: many },
  },
  {
    name: "long box",
    args: text(box(p(0, 60, 0), p(8191, 60, 3))),
    scene: { block: many },
  },
  {
    name: "many chunks",
    args: text(box(p(0, 60, 0), p(1151, 60, 27))),
    scene: { block: stone },
  },
  {
    name: "wide, one character per 2 cells",
    args: text(box(p(0, 60, 0), p(64, 66, 7))),
    scene: { block: house },
  },
  {
    name: "deep, one character per 3 cells",
    args: text(box(p(0, 60, 0), p(7, 66, 128))),
    scene: { block: house },
  },
  {
    name: "8191 cells",
    args: text(box(p(0, 0, 0), p(8190, 0, 0))),
    scene: { block: stone },
  },
  {
    name: "2049 cells",
    args: text(box(p(0, 0, 0), p(2048, 0, 0))),
    scene: { block: checker },
  },
  { name: "thirteen materials", args: text(cube16), scene: { block: many } },
  {
    name: "every character",
    args: text(box(p(0, 0, 0), p(45, 0, 0))),
    scene: {
      block: (x) =>
        block(
          "trapdoor stone_bricks water lava glass_pane fence_gate stone_slab sea_lantern soul_torch redstone_lamp candle campfire shroomlight ochre_froglight cobblestone_wall wall_sign cut_copper smooth_stone deepslate_tiles deepslate snow_layer flower_pot chest stripped_oak_log crimson_nylium basalt blue_ice mud packed_mud end_stone end_bricks chain oak_leaves tallgrass iron_block gold_block glowstone lantern light_block barrier white_wool glazed_x dirt_path grass_path stone_stairs iron_door".split(
            " "
          )[x] ?? "air"
        ),
    },
  },
  {
    name: "three kinds of air and custom blocks",
    args: text(box(p(0, 0, 0), p(7, 0, 0))),
    scene: {
      block: (x) =>
        [
          air,
          block("cave_air"),
          block("void_air"),
          { block: "my.mod:odd/glass-x", states: {} },
        ][x % 4]!,
    },
  },
];

const loading: Case[] = [
  {
    name: "unloaded",
    args: text(farAway),
    scene: { block: many, unloaded: isFar },
  },
  {
    name: "unloaded, large",
    args: text(box(p(5000, 60, 5000), p(5031, 91, 5031))),
    scene: { block: many, unloaded: isFar },
  },
  {
    name: "unloaded, uniform",
    args: text(box(p(5000, 60, 5000), p(5031, 91, 5031))),
    scene: { block: stone, unloaded: isFar },
  },
  {
    name: "unloaded, one cell",
    args: text(box(p(5000, 60, 0), p(5000, 60, 0))),
    scene: { block: stone, unloaded: isFar },
  },
  {
    name: "slow to load",
    args: text(farAway),
    scene: { block: many, unloaded: isFar, slowness: 1 },
  },
  {
    name: "never loads",
    args: text(farAway),
    scene: { block: many, unloaded: isFar, slowness: 99 },
  },
  {
    name: "no ticking area left",
    args: text(farAway),
    scene: { unloaded: isFar, refuseAreas: true },
  },
  {
    name: "half unloaded",
    args: text(box(p(3990, 60, 0), p(4009, 79, 19))),
    scene: { block: many, unloaded: isFar },
  },
  {
    name: "half unloaded, large",
    args: text(box(p(3984, 60, 0), p(4015, 91, 31))),
    scene: { block: checker, unloaded: isFar },
  },
  {
    name: "a few cells unloaded",
    args: text(cube16),
    scene: { block: many, unloaded: (x, y, z) => (x * y * z) % 97 === 5 },
  },
  {
    name: "some unreadable",
    args: text(cube16),
    scene: { block: many, unreadable: (x, _, z) => x === 4 && z > 6 },
  },
  {
    name: "one slice unreadable",
    args: text(cube24),
    scene: { block: checker, unreadable: (_x, y) => y === 70 },
  },
  {
    name: "nothing readable, image",
    args: { action: "inspect", bounds: small },
    scene: { unreadable: () => true },
  },
];

const answers: Case[] = [
  {
    name: "a slice refused once",
    args: text(cube24),
    scene: {
      block: checker,
      tamper: (t, n) =>
        isSlice(4096)(t) && n === 1 ? refused(t.id) : undefined,
    },
  },
  {
    name: "the first slice refused once",
    args: text(cube24),
    scene: {
      block: checker,
      tamper: (t, n) => (isSlice(0)(t) && n === 1 ? refused(t.id) : undefined),
    },
  },
  {
    name: "every slice refused",
    args: text(cube24),
    scene: {
      block: checker,
      tamper: (t) => (t.op === "scan_region" ? refused(t.id) : undefined),
    },
  },
  {
    name: "every read refused",
    args: text(small),
    scene: {
      block: house,
      tamper: (t) => (t.op === "loaded" ? undefined : refused(t.id)),
    },
  },
  {
    name: "result too large to keep",
    args: text(cube16),
    scene: {
      block: many,
      tamper: (t, n, a) =>
        isSlice(0)(t) && n === 1
          ? { ...a, detailUnavailable: true }
          : undefined,
    },
  },
  {
    name: "slice for another offset",
    args: text(cube16),
    scene: {
      block: many,
      tamper: spoil(2048, (d) => {
        d.offset = 0;
      }),
    },
  },
  {
    name: "slice cut short",
    args: text(cube16),
    scene: {
      block: many,
      tamper: spoil(0, (d) => {
        d.indices.pop();
      }),
    },
  },
  {
    name: "no data",
    args: text(cube16),
    scene: { block: many, tamper: spoil(0, () => null) },
  },
  {
    name: "bad palette entries",
    args: text(cube16),
    scene: {
      block: many,
      tamper: spoil(0, (d) => {
        d.palette[0] = { block: "No Colon", states: {} };
        d.palette[1] = { block: "minecraft:stone", states: { a: [1] } };
        d.palette[2] = null;
      }),
    },
  },
  {
    name: "bad indices",
    args: text(cube16),
    scene: {
      block: many,
      tamper: spoil(0, (d) => {
        d.indices[5] = 9999;
        d.indices[6] = -7;
        d.indices[7] = 1.5;
        d.indices[8] = "1";
        d.indices[9] = null;
      }),
    },
  },
  {
    name: "uniform with an extra member",
    args: text(cube24),
    scene: { block: stone, tamper: spoil(0, (d) => ({ ...d, more: 1 })) },
  },
  {
    name: "uniform for a smaller box",
    args: text(cube24),
    scene: {
      block: stone,
      tamper: spoil(0, (d) => {
        d.count--;
      }),
    },
  },
  {
    name: "uniform without states",
    args: text(cube24),
    scene: {
      block: stone,
      tamper: spoil(0, (d) => {
        d.uniform = { block: "minecraft:stone" } as Block;
      }),
    },
  },
  {
    name: "exceptions out of order",
    args: text(cube24),
    scene: {
      block: (x, y, z) => (y === 60 && z === 0 && x < 9 ? block("glass") : air),
      tamper: spoil(0, (d) => {
        d.exceptions?.reverse();
      }),
    },
  },
  {
    name: "an exception outside the box",
    args: text(cube24),
    scene: {
      block: (x, y, z) => (y === 60 && z === 0 && x < 9 ? block("glass") : air),
      tamper: spoil(0, (d) => {
        d.exceptions?.push([24 ** 3, block("glass")]);
      }),
    },
  },
  {
    name: "sparse without exceptions",
    args: text(cube24),
    scene: {
      block: (x, y, z) => (y === 60 && z === 0 && x < 9 ? block("glass") : air),
      tamper: spoil(0, (d) => {
        d.exceptions = [];
      }),
    },
  },
  {
    name: "single cells answered twice, wrongly and out of place",
    args: text(cube16),
    scene: {
      block: many,
      unloaded: (x, y, z) => (x * y * z) % 97 === 5,
      tamper: (t, n, a) => {
        if (t.op !== "scan" || n > 1) return;
        const { blocks } = structuredClone(a.data) as {
          blocks: Array<Record<string, unknown>>;
        };
        const [one, two, three, four, five, six] = blocks;
        blocks.push({ ...one, block: "minecraft:bricks" }, { ...two });
        blocks.push({ ...one, x: 99 }, { block: "minecraft:bricks" });
        Object.assign(three!, { loaded: "yes" });
        Object.assign(four!, { unloaded: true });
        Object.assign(five!, { block: "minecraft:air", states: undefined });
        Object.assign(six!, { block: "minecraft:stone", states: undefined });
        return ok(t.id, { blocks: blocks.reverse() });
      },
    },
  },
];

const packs: Case[] = (
  [
    ["no sparse answers", { sparseRegions: false }],
    ["no uniform answers", { uniformRegions: false }],
    ["no ranges", { regionRanges: false }],
    ["no region reads", { regionReads: false }],
    ["no readiness probe", { regionReadiness: false }],
  ] as const
).flatMap(([name, pack]): Case[] => [
  {
    name: `${name}: sparse world`,
    pack,
    args: text(cube24),
    scene: {
      block: (x, y, z) => (x === 3 && z === 3 && y < 70 ? block("glass") : air),
    },
  },
  {
    name: `${name}: uniform world`,
    pack,
    args: text(cube24),
    scene: { block: stone },
  },
  {
    name: `${name}: mixed world`,
    pack,
    args: text(cube16),
    scene: { block: many },
  },
  {
    name: `${name}: half unloaded`,
    pack,
    args: text(box(p(3990, 60, 0), p(4009, 79, 19))),
    scene: { block: many, unloaded: isFar },
  },
]);

const entities: Case[] = [
  {
    name: "entities in, around and outside the box",
    args: text(small),
    scene: {
      block: house,
      entities: [
        entity("minecraft:cow", p(3.25, 61, 3.75), {
          nameTag: 'Mrs "Moo" ❤\n',
        }),
        entity("minecraft:cow", p(0, 58, 0)),
        entity("minecraft:pig", p(7.999, 67, 7.999)),
        entity("minecraft:pig", p(8, 61, 3)),
        entity("minecraft:bat", p(3, 57.99, 3)),
        entity("minecraft:bat", p(3, 67.01, 3)),
        entity("minecraft:sheep", p(1e-7, 61.12345678901234, 2), {
          visual: { yaw: -12.5, baby: true, sheared: true, equipment: {} },
        }),
      ],
    },
  },
  { name: "64 entities", args: text(small), scene: { entities: crowd(64, 5) } },
  {
    name: "result over 32 KB",
    args: text(box(p(0, -64, 0), p(63, 319, 0))),
    scene: {
      block: many,
      entities: crowd(64, 5).map((e) => ({
        ...e,
        location: { ...e.location, z: 0 },
      })),
    },
    oversized: true,
  },
  {
    name: "too many entities of many kinds",
    args: text(small),
    scene: { entities: crowd(70, 15) },
  },
];

const pictures: Case[] = [
  {
    name: "image by default",
    args: { action: "inspect", bounds: small },
    scene: { block: house },
  },
  {
    name: "image, empty render",
    args: { action: "inspect", bounds: small, render: {} },
    scene: { block: house },
  },
  {
    name: "image, some views",
    args: {
      action: "inspect",
      bounds: small,
      dimension: "minecraft:overworld",
      render: { format: "image", views: ["top", "north", "iso_sw", "top"] },
    },
    scene: { block: house },
  },
  {
    name: "image, other views, cut",
    args: {
      action: "inspect",
      bounds: small,
      render: { views: ["iso", "iso_se", "iso_nw", "iso_ne"], cut_y: 62 },
    },
    scene: { block: house },
  },
  {
    name: "image, top, cut",
    args: {
      action: "inspect",
      bounds: small,
      render: { views: ["top", "west"], cut_y: 60 },
    },
    scene: { block: house },
  },
];

const withPoint = (change: Record<string, unknown>) =>
  text({ min: { ...p(0, 60, 0), ...change }, max: p(3, 63, 3) });
const invalid: Case[] = [
  {
    name: "too large by one layer",
    args: text(box(p(0, 0, 0), p(31, 32, 31))),
    fails: "Volume bounds exceed 32768 cells.",
  },
  {
    name: "enormous",
    args: text(box(p(-30000000, -64, -30000000), p(30000000, 319, 30000000))),
    fails: "Volume bounds exceed 32768 cells.",
  },
  {
    name: "too large and a bad cut",
    args: text(cube32.min && box(p(0, 0, 0), p(63, 63, 63)), { cut_y: 200 }),
    fails: "Volume bounds exceed 32768 cells.",
  },
  {
    name: "cut above",
    args: text(small, { cut_y: 67 }),
    fails: "cut_y must be within the observed volume.",
    early: true,
  },
  {
    name: "cut below, image",
    args: { action: "inspect", bounds: small, render: { cut_y: 59 } },
    fails: "cut_y must be within the observed volume.",
    early: true,
  },
  ...Object.entries({
    "x fraction": withPoint({ x: 0.5 }),
    "x string": withPoint({ x: "0" }),
    "x null": withPoint({ x: null }),
    "x missing": text({ min: { y: 1, z: 1 }, max: p(3, 63, 3) }),
    "x too low": withPoint({ x: -30000001 }),
    "z too high": withPoint({ z: 30000001 }),
    "x beyond safe integers": withPoint({ x: 1e16 }),
    "z beyond safe integers": withPoint({ z: -1e300 }),
    "y too low": withPoint({ y: -65 }),
    "y too high": withPoint({ y: 320 }),
    "three numbers out of range": text(box(p(-30000001, -65, 0), p(0, 400, 0))),
    "extra coordinate": withPoint({ w: 1 }),
    "extra coordinates": withPoint({ w: 1, "a b": 2 }),
    "extra in bounds": text({ ...small, mid: 1 }),
    "extra argument": { ...text(small), extra: 1 },
    "extra arguments": { ...text(small), extra: 1, 'quo"te': 2 },
    "extra in render": text(small, { zoom: 2 }),
    "everything out of range": {
      ...text(withPoint({ y: 999, q: 1 }).bounds, {
        cut_y: 320,
        views: [],
        zoom: 2,
      }),
      extra: 1,
    },
    "bounds missing": { action: "inspect" },
    "bounds null": text(null),
    "bounds list": text([p(0, 0, 0), p(1, 1, 1)]),
    "min list": text({ min: [0, 0, 0], max: p(1, 1, 1) }),
    "max missing": text({ min: p(0, 0, 0) }),
    "no arguments": {},
    "action missing": { bounds: small },
    "action unknown": { action: "look", bounds: small },
    "action number": { action: 1, bounds: small },
    "other dimension": { ...text(small), dimension: "minecraft:nether" },
    "dimension null": { ...text(small), dimension: null },
    "render null": { action: "inspect", bounds: small, render: null },
    "render list": { action: "inspect", bounds: small, render: [] },
    "no views": text(small, { views: [] }),
    "five views": text(small, {
      views: ["top", "iso", "north", "south", "east"],
    }),
    "unknown view": text(small, { views: ["up"] }),
    "views string": text(small, { views: "top" }),
    "view number": text(small, { views: [1] }),
    "format unknown": text(small, { format: "svg" }),
    "format null": text(small, { format: null }),
    "cut fraction": text(small, { cut_y: 61.5 }),
    "cut out of the world": text(small, { cut_y: 320 }),
    "bounds and a snapshot": { ...text(small), snapshot_id: "x" },
    "bounds and an empty snapshot": { ...text(small), snapshot_id: "" },
    "bounds and a long snapshot": {
      ...text(small),
      snapshot_id: "x".repeat(200),
    },
    "bounds, a snapshot and a candidate": {
      ...text(small),
      snapshot_id: "x",
      candidate_id: "y",
    },
    "bounds, a snapshot and a bad candidate": {
      ...text(small),
      snapshot_id: "x",
      candidate_id: 5,
    },
    "bounds and a numeric snapshot": { ...text(small), snapshot_id: 5 },
    "bounds and a candidate": { ...text(small), candidate_id: "candidate-1" },
  }).map(([name, args]): Case => ({ name, args })),
];

const unsupportedCases: Case[] = [
  {
    name: "survey",
    args: {
      action: "survey",
      bounds: { min: { x: 0, z: 0 }, max: { x: 3, z: 3 } },
    },
    only: unsupported(inspects),
  },
  {
    name: "validate_site",
    args: { action: "validate_site", bounds: small },
    only: unsupported(inspects),
  },
  {
    name: "snapshot",
    args: { action: "inspect", snapshot_id: "x" },
    only: unsupported(
      "snapshot_id: this experiment keeps no snapshots; pass bounds"
    ),
  },
  {
    name: "plans",
    args: text(small, { format: "plans" }),
    only: unsupported("render.format: this experiment supports image and text"),
  },
];

const changed = "World connection changed";
const lost: Case[] = [
  {
    name: "pack stops during the first slice",
    args: text(cube32),
    scene: { block: checker, before: breakOn("stop", isSlice(0)) },
    fails: changed,
  },
  {
    name: "pack stops midway",
    args: text(cube32),
    scene: { block: checker, before: breakOn("stop", isSlice(10240)) },
    fails: changed,
  },
  {
    name: "pack restarts midway",
    args: text(cube32),
    scene: { block: checker, before: breakOn("crash", isSlice(10240)) },
    fails: changed,
  },
  {
    name: "pack restarts while loading",
    args: text(farAway),
    scene: {
      unloaded: isFar,
      before: breakOn(
        "crash",
        (t) => t.type === "blockQueryOp" && t.op === "loaded"
      ),
    },
    fails: changed,
  },
  {
    name: "pack restarts while adding the area",
    args: text(farAway),
    scene: {
      unloaded: isFar,
      before: breakOn("crash", (t) => t.type === "cmd"),
    },
    fails: changed,
  },
  {
    name: "pack restarts during the entity query",
    args: text(small),
    scene: {
      block: house,
      before: breakOn("crash", (t) => t.type === "entityOp"),
    },
    fails: changed,
  },
];

// --- Random cases ------------------------------------------------------------

function random(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    // mulberry32
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
}

const NAMES =
  "stone dirt grass_block water sand oak_planks stone_bricks glass white_stained_glass oak_door iron_trapdoor stone_slab oak_stairs torch sea_lantern chest cobblestone_wall oak_leaves cave_air bedrock copper_block".split(
    " "
  );

function randomCase(seed: number): Case {
  const pick = random(seed);
  const chance = (percent: number) => pick(100) < percent;
  const origin = p(
    chance(10) ? 29_999_900 : pick(400) - 200,
    pick(320) - 64,
    pick(400) - 200
  );
  // Mostly small boxes; some that are as large as allowed, and some larger.
  const edge = [4, 9, 20, 33, 90][pick(5)]!;
  const max = p(
    Math.min(30_000_000, origin.x + pick(edge)),
    Math.min(319, origin.y + pick(edge)),
    Math.min(30_000_000, origin.z + pick(edge))
  );
  const palette = Array.from({ length: 1 + pick(9) }, () =>
    block(
      NAMES[pick(NAMES.length)]!,
      chance(30) ? { facing: pick(4), open: chance(50) } : {}
    )
  );
  const salt = pick(2 ** 31);
  const noise = (x: number, y: number, z: number, n: number) => {
    let h = Math.imul(x + salt, 73856093) ^ Math.imul(y, 19349663);
    h = Math.imul(h ^ Math.imul(z, 83492791), 2654435761);
    return ((h ^ (h >>> 15)) >>> 0) % n;
  };
  const style = pick(4);
  const filling = (x: number, y: number, z: number): Block => {
    if (style === 0) return palette[0]!;
    if (style === 1)
      return noise(x, y, z, 900)
        ? air
        : palette[noise(x, z, y, palette.length)]!;
    if (style === 2) return palette[Math.abs(y >> 2) % palette.length]!;
    return noise(x, y, z, 3) ? air : palette[noise(x, z, y, palette.length)]!;
  };
  const edgeX = origin.x + pick(max.x - origin.x + 1);
  const gaps = pick(6);
  const missing: Scene["unloaded"] =
    gaps === 0
      ? (x) => x >= edgeX
      : gaps === 1
        ? (x, y, z) => noise(x, y, z, 40) === 0
        : gaps === 2
          ? () => true
          : undefined;
  const stays = chance(30);
  const flip = chance(20);
  const cut = chance(25)
    ? Math.min(319, origin.y + pick(max.y - origin.y + 2))
    : undefined;
  const cells =
    (max.x - origin.x + 1) * (max.y - origin.y + 1) * (max.z - origin.z + 1);
  const early =
    cut !== undefined && cut > max.y && cells <= SCAN_LIMITS.MAX_VOLUME_CELLS;
  const views = ["top", "iso", "iso_nw", "north", "west"].filter(() =>
    chance(40)
  );
  const pack = chance(20)
    ? {
        [[
          "sparseRegions",
          "uniformRegions",
          "regionRanges",
          "regionReads",
          "regionReadiness",
        ][pick(5)]!]: false,
      }
    : undefined;
  return {
    name: `random ${seed}`,
    args: {
      action: "inspect",
      bounds: flip ? box(max, origin) : box(origin, max),
      render: {
        ...(chance(85) ? { format: "text" } : {}),
        ...(cut !== undefined ? { cut_y: cut } : {}),
        ...(views.length && views.length < 5 ? { views } : {}),
      },
    },
    scene: {
      block: filling,
      ...(missing
        ? stays
          ? { unreadable: missing }
          : { unloaded: missing }
        : {}),
      ...(chance(5) ? { slowness: 1 } : {}),
      ...(chance(5) ? { refuseAreas: true } : {}),
      entities: Array.from({ length: chance(40) ? pick(12) : 0 }, () =>
        entity(
          `minecraft:${["cow", "pig", "player"][pick(3)]}`,
          p(
            origin.x - 2 + pick(100 * (max.x - origin.x + 5)) / 100,
            origin.y - 3 + pick(100 * (max.y - origin.y + 7)) / 100,
            origin.z - 2 + pick(100 * (max.z - origin.z + 5)) / 100
          ),
          chance(30) ? { nameTag: `N${pick(9)}` } : {}
        )
      ),
    },
    ...(pack ? { pack } : {}),
    ...(early ? { early } : {}),
  };
}

// --- Main --------------------------------------------------------------------

function option(name: string, fallback: number): number {
  const found = process.argv.find((a) => a.startsWith(`--${name}=`));
  return found ? Number(found.slice(name.length + 3)) : fallback;
}

const executable = process.argv[2];
assert(executable, "Usage: bun parity/scan.ts BLOOD_BRIDGE");
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
const [tsPack, tsMcp, bloodPack, bloodMcp] = await freePorts(4);
process.env["MCP_BRIDGE_TOKEN"] = TOKEN;
const log = console.error;
console.error = () => {}; // The bridge reports every reconnect.
const server = new MinecraftPackMCPServer();
await server.start(tsPack!, tsMcp!, TOKEN);
const native = Bun.spawn(
  [resolve(executable), `--port=${bloodPack}`, `--mcp-port=${bloodMcp}`],
  { env: { MCP_BRIDGE_TOKEN: TOKEN }, stdout: "ignore", stderr: "pipe" }
);
const said = new Response(native.stderr).text();
let finished = false;
void native.exited.then(async (status) => {
  if (finished) return;
  // Without this, every later case would wait for a bridge that is gone.
  log(`The Blood bridge exited with ${status}: ${await said}`);
  process.exit(1);
});

const seed = option("seed", 1);
const parts = option("parts", 1);
const part = option("part", 0);
const cases = [
  ...worlds,
  ...loading,
  ...answers,
  ...packs,
  ...entities,
  ...pictures,
  ...invalid,
  ...unsupportedCases,
  ...lost,
  ...Array.from({ length: option("random", 300) }, (_, i) =>
    randomCase(seed * 1_000_000 + i)
  ),
]
  .filter((c) => !only || c.name.includes(only))
  .filter((_, i) => i % parts === part);

let failed = 0;
try {
  const ts = await connect(tsPack!, tsMcp!);
  const blood = await connect(bloodPack!, bloodMcp!);
  currentPack = JSON.stringify({ sparseRegions: true });
  for (const test of cases) {
    const problems = await compare(ts, blood, test).catch((error: unknown) => [
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    ]);
    if (problems.length === 0) continue;
    failed++;
    console.log(`MISMATCH ${test.name}: ${JSON.stringify(test.args)}`);
    for (const problem of problems) console.log(`  ${problem.slice(0, 1500)}`);
  }

  // The same box again: a mixed box is then read without asking about the whole.
  if (!only) {
    await setPack([ts, blood]);
    for (const side of [ts, blood]) side.world.enter({ block: checker });
    for (let i = 0; i < 12; i++) {
      const counts = [];
      for (const side of [ts, blood]) {
        side.pack.clearLog();
        const { data } = read(await side.client.callTool("scan", text(cube24)));
        const asked = requests(side).filter((r) => r.includes("probeUniform"));
        counts.push([(data as { readCalls: number }).readCalls, asked.length]);
      }
      if (isDeepStrictEqual(counts[0], counts[1])) continue;
      failed++;
      console.log(`MISMATCH repeat ${i}: ${JSON.stringify(counts)}`);
    }
  }

  // Many scans at once, each of its own box, so that slices of all of them are mixed.
  if (!only) {
    await setPack([ts, blood]);
    const boxes = Array.from({ length: 24 }, (_, i) =>
      box(p(i * 40, 60, 0), p(i * 40 + 6 + i, 60 + (i % 7) * 4, 25))
    );
    const all = await Promise.all(
      [ts, blood].map((side) => {
        side.world.enter({
          block: many,
          unloaded: (x) => x % 40 === 3 && x > 600,
        });
        return Promise.all(
          boxes.map(async (b) =>
            withoutTimes(read(await side.client.callTool("scan", text(b))))
          )
        );
      })
    );
    boxes.forEach((b, i) => {
      if (isDeepStrictEqual(withoutSnapshot(all[0]![i]!), all[1]![i])) return;
      failed++;
      console.log(`MISMATCH at once: ${JSON.stringify(b)}`);
    });
    for (const side of [ts, blood])
      if (side.world.areas.size) {
        failed++;
        console.log(`MISMATCH at once: ${side.world.areas.size} areas left`);
      }
  }
  await blood.pack.stop();
} finally {
  finished = true;
  native.kill("SIGTERM");
  const status = await native.exited;
  if (status !== 0) {
    failed++;
    log(`The Blood bridge exited with ${status}: ${await said}`);
  }
}
for (const [name, reason] of Object.entries(DIFFERENCES))
  console.log(
    `intended difference, ${used.get(name as Difference) ?? 0} cases: ${name}: ${reason}`
  );
console.log(
  `${cases.length} cases, ${compared} pictures, ${failed} mismatches`
);
process.exit(failed ? 1 : 0);
