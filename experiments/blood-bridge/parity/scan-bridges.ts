/** What `scan.ts` and `survey.ts` share: a fake world that scans can read, the two bridges in front
 * of it, and the comparison of what they make of the same calls. */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  encodeSurface,
  surfaceLocations,
} from "../../../behavior-pack/src/compact-reads.js";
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
  makePlayer,
  type FakeEntityState,
} from "../../../tests/helpers/fake-world.js";
import {
  McpTestClient,
  type ToolCallOutcome,
} from "../../../tests/helpers/mcp-client.js";
import { decodePng } from "./harness.js";

const TOKEN = "scan-parity-token";

// --- Worlds ------------------------------------------------------------------

export type States = Record<string, string | number | boolean>;
export interface Block {
  block: string;
  states: States;
}
export interface Point {
  x: number;
  y: number;
  z: number;
}
export interface Bounds {
  min: Point;
  max: Point;
}
export type BlockQuery = Extract<Task, { type: "blockQueryOp" }>;

/** The surface of a column as the pack reports it. */
export interface Top {
  y: number;
  blockName: string;
  groundY?: number;
  groundBlock?: string;
}

/** What both worlds hold during one case. */
export interface Scene {
  /** The surface of the ground, which `block` should agree with. */
  top?: (x: number, z: number) => Top;
  /** Replaces the answer to a task that is not a block query. */
  reply?: (task: Task) => Partial<TaskResult> | undefined;
  /** Where the players are, in the order of PLAYERS. */
  players?: Array<{ location: Point; yaw?: number; dimension?: string }>;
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

export const air: Block = { block: "minecraft:air", states: {} };
export const block = (id: string, states: States = {}): Block => ({
  block: `minecraft:${id}`,
  states,
});
export const inside = (b: Bounds, x: number, y: number, z: number) =>
  x >= b.min.x &&
  x <= b.max.x &&
  y >= b.min.y &&
  y <= b.max.y &&
  z >= b.min.z &&
  z <= b.max.z;
export const ok = (id: string, data: unknown): TaskResult => ({
  id,
  statusCode: 0,
  statusMessage: "",
  data,
});
export const refused = (id: string): TaskResult => ({
  id,
  statusCode: -1,
  statusMessage: "refused by the test",
});

/** Everybody online, the usual player first. */
export const PLAYERS = ["Gaby", "Ann Lee", 'a"b', "José 😀"];

export class ScanWorld extends FakeWorld {
  constructor() {
    super({ players: PLAYERS.map((name) => makePlayer(name)) });
  }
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
    for (const [i, player] of this.players.entries()) {
      const { location, yaw, dimension } = scene.players?.[i] ?? {
        location: { x: 0.5, y: 64, z: 0.5 },
      };
      Object.assign(player, {
        location,
        rotation: { x: 0, y: yaw ?? 0 },
        dimension: dimension ?? "minecraft:overworld",
      });
    }
  }

  override getBlockDirect(x: number, y: number, z: number): Block {
    return this.scene.block?.(x, y, z) ?? air;
  }

  private surface(x: number, z: number): Top | null {
    if (!this.read({ x, y: 64, z })) return null;
    if (this.scene.top) return this.scene.top(x, z);
    for (let y = 100; y >= -64; y--) {
      const { block } = this.getBlockDirect(x, y, z);
      if (block !== "minecraft:air") return { y, blockName: block };
    }
    return null;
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
    if (task.type !== "blockQueryOp") {
      const reply = this.scene.reply?.(task);
      return reply
        ? { id: task.id, statusCode: 0, statusMessage: "", ...reply }
        : super.executeTask(task);
    }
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
    if (task.op === "heightmap") {
      const places = task.compact ? surfaceLocations(task) : task.columns!;
      const columns = places.map(({ x, z }) => ({
        x,
        z,
        ...(this.surface(x, z) ?? { y: null, blockName: null }),
      }));
      return ok(
        task.id,
        task.compact ? encodeSurface(columns, task.offset!) : { columns }
      );
    }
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

export interface Side {
  world: ScanWorld;
  pack: FakePack;
  client: McpTestClient;
  /** The same user under another controller ID. */
  stranger: McpTestClient;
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
  const url = `http://127.0.0.1:${mcpPort}`;
  const [client, stranger] = [1, 2].map(() => new McpTestClient(url, TOKEN));
  await Promise.all([client!.connect(), stranger!.connect()]);
  return { world, pack, client: client!, stranger: stranger!, packUrl };
}

export interface Bridges {
  ts: Side;
  blood: Side;
  /** The capabilities that both packs have now. */
  pack: string;
  /** Ends both. Returns whether Blood shut down as it should. */
  stop: () => Promise<boolean>;
}

/** Starts both bridges, each with a pack of its own. The process ends if Blood does. */
export async function startBridges(executable: string): Promise<Bridges> {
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
  process.on("exit", () => native.kill("SIGKILL"));
  void native.exited.then(async (status) => {
    if (finished) return;
    // Without this, every later case would wait for a bridge that is gone.
    log(`The Blood bridge exited with ${status}: ${await said}`);
    process.exit(1);
  });
  const ts = await connect(tsPack!, tsMcp!);
  const blood = await connect(bloodPack!, bloodMcp!);
  const stop = async () => {
    await blood.pack.stop();
    finished = true;
    native.kill("SIGTERM");
    const status = await native.exited;
    if (status) log(`The Blood bridge exited with ${status}: ${await said}`);
    return status === 0;
  };
  return { ts, blood, pack: '{"sparseRegions":true}', stop };
}

// --- Calls -------------------------------------------------------------------

/** One call of a case. */
export interface Step {
  /** The arguments, or how to make them from the earlier results of the case. The text "$SNAPSHOT"
   * stands for the newest snapshot, and "$FIRST" for the first one. */
  args: unknown;
  /** The bridge must fail with this message, so that the case tests what it says. */
  fails?: string;
  /** Another controller sends it. */
  stranger?: true;
  /** Milliseconds to wait before it. */
  after?: number;
  /** The pack leaves and comes back before it. */
  reconnect?: true;
}

export interface Case {
  name: string;
  steps: Step[];
  scene?: Scene;
  /** Changes to the pack's capabilities for this case. */
  pack?: Record<string, boolean>;
}

type Json = Record<string, unknown>;

/** What one call gave, with everything replaced that differs between any two runs. */
interface Result {
  /** Text that the schema refused, or the exact text of the result object. */
  text: string;
  data: Json | undefined;
  /** The size and a hash of the pixels of each picture. */
  images: string[];
  /** The exact text of a result that was kept, and how it was cut into pages. */
  kept?: { text: string; pages: number[] };
  /** What the pack was asked, without IDs. */
  requests: string[];
  /** The kinds of these tasks in the order in which they came, without repeats. */
  order: string[];
}

function fingerprint(data: string): string {
  const { width, height, pixels } = decodePng(Buffer.from(data, "base64"));
  return `${width}x${height} ${Bun.hash(pixels)}`;
}

const UUID =
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;

/** The snapshots that one side made in a case. */
class Session {
  readonly snapshots: string[] = [];
  private readonly expiry = new Map<string, number>();
  readonly results: Json[] = [];

  /** Checks times and handles, and replaces them. */
  settle(text: string, started: number): string {
    const now = Date.now();
    const { data } = JSON.parse(text) as { data?: Json };
    if (data) {
      const { startedAt, completedAt } = data["capture"] as Record<
        string,
        number
      >;
      assert(startedAt! <= completedAt!, "capture runs backwards");
      if (data["historical"] !== true)
        assert(startedAt! >= started - 2 && completedAt! <= now + 2);
      assert.deepEqual(text.match(ISO), [
        new Date(startedAt!).toISOString(),
        new Date(completedAt!).toISOString(),
      ]);
      const id = data["snapshot_id"] as string | undefined;
      if (id !== undefined) {
        const expires = data["expires_at"] as number;
        assert(
          text.includes(`Snapshot: ${id}. `),
          "no snapshot in the message"
        );
        if (data["historical"]) assert.equal(expires, this.expiry.get(id));
        else {
          assert(!this.snapshots.includes(id), "a snapshot ID came twice");
          assert(expires >= started + 29_998 && expires <= now + 30_002);
          this.snapshots.push(id);
          this.expiry.set(id, expires);
        }
      }
    }
    return text
      .replace(/minecraft:\/\/operations\/[\w-]+/g, "RECEIPT")
      .replace(ISO, "TIME")
      .replace(/"(startedAt|completedAt|expires_at|expiresAt)":\d+/g, '"$1":0')
      .replace(UUID, (id) => {
        const i = this.snapshots.indexOf(id);
        return i < 0 ? "HANDLE" : `SNAPSHOT_${i}`;
      });
  }
}
/** A result text without times and handles, for calls that are not checked one by one. */
export const withoutHandles = (text: string) =>
  text
    .replace(ISO, "TIME")
    .replace(/"(startedAt|completedAt|expires_at)":\d+/g, '"$1":0')
    .replace(UUID, "HANDLE");
export const p = (x: number, y: number, z: number): Point => ({ x, y, z });
const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;

async function readPart(side: Side, uri: string): Promise<Json> {
  const reply = await side.client.readResource(uri);
  assert(reply.result, `${uri}: ${JSON.stringify(reply.error)}`);
  const [part] = reply.result["contents"] as Json[];
  assert.equal(part!["uri"], uri);
  return part!;
}

/** Reads a kept result, page by page. */
async function readKept(side: Side, index: string) {
  const about = JSON.parse(
    (await readPart(side, index))["text"] as string
  ) as Json;
  const pages: number[] = [];
  let text = "";
  for (let next = about["first"] as string | null; next;) {
    const page = JSON.parse((await readPart(side, next))["text"] as string) as {
      offset: number;
      chunk: string;
      next: string | null;
    };
    assert.equal(page.offset, text.length);
    pages.push(page.offset);
    text += page.chunk;
    next = page.next;
  }
  assert.equal(text.length, about["characters"]);
  const images: string[] = [];
  for (let i = 0; i < (about["imageCount"] as number); i++) {
    const part = await readPart(side, index.replace(/index$/, `image-${i}`));
    images.push(part["blob"] as string);
  }
  return { text, pages, images };
}

const greets = (task: Task) =>
  // The TypeScript bridge greets a pack that connects.
  task.type === "cmd" && task.cmd.startsWith("say ");

/** What the pack was asked, without IDs and in a fixed order: the order of
 * reads in flight together is not part of the contract. */
export function requests(side: Side): string[] {
  return side.pack.tasksSeen
    .filter((task) => !greets(task))
    .map((task) => {
      const { id: _, ...rest } = task;
      if (rest.type === "cmd") rest.cmd = rest.cmd.replace(/mcprd_\w+/, "AREA");
      return JSON.stringify(
        Object.fromEntries(
          Object.entries(rest).sort(([a], [b]) => a.localeCompare(b))
        )
      );
    })
    .sort();
}

/** The kinds of the tasks in order. Reads of one kind may overtake each other. */
function orderOf(side: Side): string[] {
  const kinds = side.pack.tasksSeen
    .filter((task) => !greets(task))
    .map((task) =>
      task.type === "cmd"
        ? task.cmd.split(" ").slice(0, 2).join(" ")
        : `${task.type} ${"op" in task ? task.op : ""}${"compact" in task ? " compact" : ""}`
    );
  return kinds.filter((kind, i) => kind !== kinds[i - 1]);
}

/** Calls `scan` and takes what differs between any two runs out of the result. */
async function send(side: Side, step: Step, session: Session): Promise<Result> {
  if (step.after) await Bun.sleep(step.after);
  if (step.reconnect) {
    await side.pack.stop();
    await side.pack.start();
  }
  await side.pack.drain();
  side.pack.clearLog();
  const made =
    typeof step.args === "function"
      ? (step.args as (results: Json[]) => unknown)(session.results)
      : step.args;
  const args = JSON.parse(
    JSON.stringify(made)
      .replaceAll("$SNAPSHOT", session.snapshots.at(-1) ?? "none")
      .replaceAll("$FIRST", session.snapshots[0] ?? "none")
  ) as Json;
  const started = Date.now();
  const caller = step.stranger ? side.stranger : side.client;
  const call: ToolCallOutcome = await caller.callTool("scan", args);
  const seen = { requests: requests(side), order: orderOf(side) };
  const envelope = call.raw.result?.["structuredContent"] as Json | undefined;
  if (!envelope) {
    session.results.push({});
    return { text: call.text, data: undefined, images: [], ...seen };
  }
  // The text must repeat the structured result.
  assert.deepEqual(JSON.parse(call.text), envelope);
  assert.equal(call.isError, envelope["success"] !== true);
  let images = call.images.map(({ data }) => data);
  const uri = (envelope["delivery"] as Json | undefined)?.["uri"];
  let kept: Result["kept"];
  if (typeof uri === "string") {
    const { text, pages, images: all } = await readKept(side, uri);
    assert.deepEqual(all.slice(0, images.length), images);
    images = all;
    // First the whole text, which has the capture and the snapshot.
    kept = { text: session.settle(text, started), pages };
  }
  const text = session.settle(call.text, started);
  const data = (JSON.parse(kept?.text ?? text) as { data?: Json }).data;
  session.results.push(data ?? {});
  const pictures = images.map(fingerprint);
  return { text, data, images: pictures, ...(kept ? { kept } : {}), ...seen };
}

/** Counts of what was compared, for the end of a script. */
export const compared = { calls: 0, pictures: 0, kept: 0 };

/** Registers both packs with other capabilities. */
export async function setPack(
  bridges: Bridges,
  change: Record<string, boolean> = {}
): Promise<void> {
  const wanted = { sparseRegions: true, ...change };
  const key = JSON.stringify(wanted);
  if (key === bridges.pack) return;
  for (const side of [bridges.ts, bridges.blood]) {
    await side.pack.stop();
    capabilities.set(side.packUrl, wanted);
    side.world.enter({});
    await side.pack.start();
  }
  bridges.pack = key;
}

/** Shows where two values begin to differ. */
function difference(ts: unknown, blood: unknown): string {
  const [a, b] = [ts, blood].map((value) =>
    typeof value === "string" ? value : (JSON.stringify(value) ?? "nothing")
  );
  let same = 0;
  while (same < a!.length && a![same] === b![same]) same++;
  const from = Math.max(0, same - 150);
  return `, from character ${same}\n    TypeScript ${a!.slice(from, same + 350)}\n    Blood      ${b!.slice(from, same + 350)}`;
}

/** Runs a case on both bridges and lists what differs. */
export async function compareCase(
  bridges: Bridges,
  test: Case
): Promise<string[]> {
  await setPack(bridges, test.pack);
  const problems: string[] = [];
  const { ts, blood } = bridges;
  const run = async (side: Side) => {
    side.world.enter(test.scene ?? {});
    side.world.stop = () => void side.pack.stop();
    const session = new Session();
    const results: Result[] = [];
    for (const step of test.steps)
      results.push(await send(side, step, session));
    return results;
  };
  const [want, got] = await Promise.all([run(ts), run(blood)]);
  for (const [i, step] of test.steps.entries()) {
    const [a, b] = [want[i]!, got[i]!];
    compared.calls++;
    compared.pictures += a.images.length;
    if (a.kept) compared.kept++;
    if (step.fails !== undefined) {
      const { success, message } = JSON.parse(a.text) as Json;
      if (success !== false || message !== step.fails)
        problems.push(
          `step ${i}: the case does not test what it says: ${a.text}`
        );
    }
    for (const key of ["text", "kept", "images", "requests", "order"] as const)
      if (!isDeepStrictEqual(a[key], b[key]))
        problems.push(`step ${i}, ${key}${difference(a[key], b[key])}`);
  }
  if (ts.world.added !== blood.world.added)
    problems.push(`ticking areas: ${blood.world.added}, not ${ts.world.added}`);
  const breaks = test.scene?.before !== undefined;
  for (const side of [ts, blood]) {
    const { size } = side.world.areas;
    if (!breaks && size) problems.push(`${size} ticking areas are left`);
    side.world.enter({});
    if (!breaks) continue;
    // Such a case may have stopped its pack, or left it without a connection.
    await side.pack.stop();
    await side.pack.start();
  }
  return problems;
}

/** Runs cases one after another and prints what differs. Returns how many cases do. */
export async function compareAll(
  bridges: Bridges,
  cases: Case[]
): Promise<number> {
  let failed = 0;
  for (const test of cases) {
    const problems = await compareCase(bridges, test).catch(
      (error: unknown) => [
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      ]
    );
    if (!problems.length) continue;
    failed++;
    console.log(
      `MISMATCH ${test.name}: ${JSON.stringify(test.steps.map(({ args }) => (typeof args === "function" ? "made" : args))).slice(0, 600)}`
    );
    for (const problem of problems) console.log(`  ${problem.slice(0, 1800)}`);
  }
  return failed;
}

/** A generator of whole numbers below `n`, the same for the same seed. */
export function random(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    // mulberry32
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
}

let entityId = 0;
export function entity(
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

/** Breaks the connection the first time that `when` holds. */
export const breakOn = (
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
