/**
 * Compares the embodied agent in Blood with the TypeScript original: views, choices, prompts, reflexes,
 * roles, memory files, arguments, pictures and whole runs, character by character.
 *
 *     bun parity/embodied.ts [--part=parts|runs|recorded|pictures|files|tool] [--seed=1] [--scale=1]
 *     bun parity/embodied.ts --part=branches    # which branches of TypeScript the cases reach
 *
 * Without a part it runs all but the last, in under a minute. Whole runs have a clock and a disk of
 * their own, a scripted decision service, and either a small world (`embodied-world.ts`) or what the
 * TypeScript tests answered. Nothing contacts the Jev service.
 *
 * KNOWN lists every accepted difference with its reason. One that no longer occurs is a failure.
 */
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  embodiedMemory,
  hostedMemory,
  type Memory,
} from "../../src/controller/embodied/memory.js";
import { usablePicture } from "../../src/controller/embodied/vision.js";
import { ObserveTool } from "../../src/tools/core/observe.js";
import { startHarness } from "../../tests/helpers/harness.js";
import type { Coverage } from "./coverage.js";
import { type Ask, glances, randomAsks } from "./embodied-cases.js";
import type { original as Original, Said } from "./embodied-originals.js";
import { type JsonObject, rpc, type Side } from "./bridges.js";
import {
  decodePng,
  option,
  Output,
  Report,
  Script,
  withExecutable,
} from "./harness.js";
import { onFreePorts } from "./ports.js";

const SEED = option("seed", 1);
const SCALE = option("scale", 1);
const PART = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
const HERE = import.meta.dir;
const ROOT = join(HERE, "../..");

/** An accepted difference. `is` says whether it explains what Blood answered. */
interface Known {
  why: string;
  parts: string[];
  is: (ask: Ask, ts: string, blood: string) => boolean;
}
const KNOWN: Record<string, Known> = {
  "half a pair": {
    why: "JavaScript texts can hold half of a surrogate pair. Blood texts cannot, and have U+FFFD in its place, as in the other tools.",
    parts: ["parts"],
    is: (_ask, ts, blood) =>
      ts.replace(/\\ud[89a-f][0-9a-f]{2}/g, "\ufffd") === blood,
  },
};

/** Tests whose use of the controller is recorded and then done in both languages. */
const TESTS = [
  "agent-controller",
  "intent",
  "perception",
  "recording",
  "recovery",
  "service",
  "tool",
  "vision",
];

/** Bundles a script with the clock and the disk of the parity checks in place of real ones. */
async function bundled(
  entry: string,
  dir: string,
  target: "bun" | "node"
): Promise<string> {
  const stand = (name: string) => JSON.stringify(join(HERE, name));
  const built = await Bun.build({
    entrypoints: [join(HERE, `${entry}.ts`)],
    target,
    outdir: dir,
    plugins: [
      {
        name: "clock and disk",
        setup(build) {
          build.onLoad(
            {
              filter: /src\/controller\/embodied\/(?:controller|memory)\.ts$/,
            },
            async ({ path }) => {
              const source = await Bun.file(path).text();
              const contents = source
                .replace('"node:timers/promises"', stand("embodied-clock.ts"))
                .replace('"node:fs/promises"', stand("embodied-files.ts"));
              assert.notEqual(contents, source);
              return { contents, loader: "ts" };
            }
          );
        },
      },
    ],
  });
  assert(built.success, built.logs.map((l) => l.message).join("\n"));
  return join(dir, `${entry}.js`);
}

async function inTemp<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "embodied-"));
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The program that all parts share, once it is built. */
const DRIVER = "EMBODIED_DRIVER";
const buildDriver = (use: (path: string) => Promise<boolean>) =>
  withExecutable(
    "bridge.parity.embodied.main",
    ["foundation", "embodied"],
    use,
    true
  );

/** Hands requests to Blood, and gives its answers. */
async function askBlood(script: Script, use: (out: Output) => void) {
  const input = script.bytes();
  const ask = async (path: string) => {
    const child = Bun.spawn([path], {
      stdin: input,
      stdout: "pipe",
      stderr: "inherit",
    });
    const said = await new Response(child.stdout).arrayBuffer();
    assert.equal(await child.exited, 0);
    const out = new Output(new Uint8Array(said));
    use(out);
    out.finish();
    return true;
  };
  const built = process.env[DRIVER];
  await (built === undefined ? buildDriver(ask) : ask(built));
}

/** What the TypeScript tests do with the controller. */
function recorded(): Promise<Ask[]> {
  return inTemp(async (dir) => {
    const file = join(dir, "record.jsonl");
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        "--preload",
        join(HERE, "record-embodied.ts"),
        ...TESTS.map((t) => `./tests/embodied-${t}.test.ts`),
      ],
      {
        cwd: ROOT,
        env: { ...process.env, EMBODIED_RECORD: file },
        stdout: "ignore",
        stderr: "pipe",
      }
    );
    const said = await new Response(child.stderr).text();
    assert.equal(await child.exited, 0, said);
    return readFileSync(file, "utf8")
      .trimEnd()
      .split("\n")
      .map((line): Ask => {
        const [op, args] = JSON.parse(line) as [string, string[]];
        return { group: `recorded ${op}`, op, args };
      });
  });
}

async function asksOf(part: string): Promise<Ask[]> {
  return part === "recorded" ? recorded() : randomAsks(part, SEED, SCALE);
}

/** Asks both languages the same. */
async function compare(part: string): Promise<boolean> {
  const report = new Report();
  const known = new Map<string, number>();
  await inTemp(async (dir) => {
    const { original } = (await import(
      await bundled("embodied-originals", dir, "bun")
    )) as { original: typeof Original };
    const pairs: { ask: Ask; ts: string }[] = [];
    const script = new Script();
    let skipped = 0;
    for (const ask of await asksOf(part)) {
      let said: Said;
      try {
        said = await original(ask.op, ask.args);
      } catch (error) {
        // Some tests make up views that the transport would refuse.
        if (part !== "recorded") throw error;
        skipped++;
        continue;
      }
      pairs.push({ ask, ts: said.answer });
      script
        .op(ask.op.toUpperCase())
        .list(said.asked ?? ask.args, (text) => script.text(text));
    }
    if (skipped > 0) console.log(`${skipped} recorded views make no sense`);
    await askBlood(script, (out) => {
      for (const { ask, ts } of pairs) {
        const blood = out.text();
        if (blood === ts) {
          report.add(ask.group, null);
          continue;
        }
        const why = Object.keys(KNOWN).find((k) =>
          KNOWN[k]!.is(ask, ts, blood)
        );
        if (why) known.set(why, (known.get(why) ?? 0) + 1);
        let at = 0;
        while (blood[at] === ts[at]) at++;
        const near = (s: string) => s.slice(Math.max(0, at - 60), at + 160);
        report.add(
          ask.group,
          why
            ? null
            : `${JSON.stringify(ask.args).slice(0, 300)}\n    TypeScript ..${near(ts)}\n    Blood ..${near(blood)}`
        );
      }
    });
  });
  let clean = report.print();
  for (const [name, { why, parts }] of Object.entries(KNOWN)) {
    if (!parts.includes(part)) continue;
    const count = known.get(name) ?? 0;
    clean &&= count > 0;
    console.log(
      count > 0
        ? `accepted, ${name}: ${count} times. ${why}`
        : `${name} no longer occurs. Take it out of KNOWN.`
    );
  }
  return clean;
}

// ── The tool as it is advertised ───────────────────────────────────────────

async function compareTool(): Promise<boolean> {
  const harness = await onFreePorts(0, () =>
    startHarness({ pollIntervalMs: 50 })
  );
  let theirs: JsonObject;
  try {
    const side = {
      name: "TypeScript",
      url: `http://127.0.0.1:${harness.mcpPort}/mcp`,
      // startHarness puts its token here.
      token: process.env["MCP_BRIDGE_TOKEN"]!,
    } as Side;
    const { tools } = (await rpc(side, "tools/list", "")) as {
      tools: JsonObject[];
    };
    theirs = tools.find((t) => t["name"] === "embodied_agent")!;
  } finally {
    await harness.stop();
  }
  let ours = "";
  await askBlood(
    new Script().op("S").list([], () => 0),
    (out) => {
      ours = out.text();
    }
  );
  const report = new Report();
  const same =
    ours === JSON.stringify([theirs["description"], theirs["inputSchema"]]);
  report.add("description and schema", same ? null : ours.slice(0, 300));
  return report.print();
}

// ── Pictures ───────────────────────────────────────────────────────────────

/** Draws what glances saw. The files may be packed in another way, but not show anything else. */
async function comparePictures(): Promise<boolean> {
  const seen = glances(SEED, Math.ceil(60 * SCALE));
  const script = new Script();
  const theirs: string[] = [];
  for (const data of seen) {
    const tool = new ObserveTool({
      observe: () => Promise.resolve({ success: true, data }),
    } as never);
    const said = await tool.execute({
      agent: "Tim",
      quality: "glance",
    });
    theirs.push(said.images![0]!.data);
    script.op("G").list([JSON.stringify(data)], (text) => script.text(text));
  }
  const report = new Report();
  let largest = 0;
  await askBlood(script, (out) => {
    for (const [i, png] of theirs.entries()) {
      const [file, isUsable] = JSON.parse(out.text()) as [string, boolean];
      largest = Math.max(largest, file.length);
      const [a, b] = [png, file].map((f) =>
        decodePng(Buffer.from(f, "base64"))
      );
      const same =
        a!.width === b!.width &&
        a!.height === b!.height &&
        Buffer.compare(a!.pixels, b!.pixels) === 0;
      report.add("pictures of glances", same ? null : `picture ${i}`);
      report.add(
        "pictures that may be sent",
        isUsable && usablePicture(png) ? null : `picture ${i}: ${file.length}`
      );
    }
  });
  console.log(
    `The largest picture of Blood has ${largest} of 700000 characters.`
  );
  return report.print();
}

// ── Files on a real disk ───────────────────────────────────────────────────

const MEMORY: Memory = {
  version: 1,
  episodes: [{ at: 5, skill: "listen", result: "completed" }],
  sightings: [],
  people: [{ name: "Ann", at: 5, yaw: -3.5, distance: 2 }],
  conversations: [{ at: 6, from: "Ann", message: '"🐑"\\' }],
  experience: [{ skill: "listen", completed: 1, failed: 0 }],
};
const SAVED = JSON.stringify(MEMORY);
const EMPTY =
  '{"version":1,"episodes":[],"sightings":[],"people":[],"conversations":[],"experience":[]}';
const URL_ = "http://127.0.0.1:3000/mcp/player";

/** One thing to do with the file of `agent_a_b`, after `before` has set the scene. */
interface FileCase {
  name: string;
  before?: (dir: string, file: string) => void;
  /** `owned` is the file of a player with a token, and `deep` one in directories to be made. */
  who?: "owned" | "deep";
  does: "load" | "save" | "remove";
}
const put = (text: string, mode: number) => (dir: string, file: string) => {
  mkdirSync(dir, { mode: 0o755 });
  writeFileSync(file, text);
  chmodSync(file, mode);
};
const FILE_CASES: FileCase[] = [
  { name: "no directory", does: "load" },
  { name: "no file", before: (dir) => mkdirSync(dir), does: "load" },
  { name: "a file", before: put(SAVED, 0o600), does: "load" },
  {
    name: "a file of its own",
    who: "owned",
    before: put(SAVED, 0o600),
    does: "load",
  },
  { name: "an empty file", before: put("", 0o600), does: "load" },
  { name: "half a file", before: put(SAVED.slice(0, 90), 0o600), does: "load" },
  { name: "text after the end", before: put(`${SAVED}x`, 0o600), does: "load" },
  {
    name: "a byte order mark",
    before: put(`\ufeff${SAVED}`, 0o600),
    does: "load",
  },
  { name: "blanks around it", before: put(` ${SAVED}\n`, 0o600), does: "load" },
  {
    name: "another version",
    before: put(SAVED.replace('"version":1', '"version":2'), 0o600),
    does: "load",
  },
  {
    name: "no version",
    before: put(SAVED.replace('"version":1,', ""), 0o600),
    does: "load",
  },
  {
    name: "a new member",
    before: put(SAVED.replace("{", '{"more":1,'), 0o600),
    does: "load",
  },
  {
    name: "an old file without people",
    before: put(SAVED.replace(/"people":\[.*?\],/, ""), 0o600),
    does: "load",
  },
  {
    name: "a file that may not be read",
    before: put(SAVED, 0o000),
    does: "load",
  },
  {
    name: "a directory in its place",
    before: (_dir, file) => mkdirSync(file, { recursive: true }),
    does: "load",
  },
  {
    name: "a file in place of the directory",
    before: (dir) => writeFileSync(dir, ""),
    does: "load",
  },
  { name: "the first file", does: "save" },
  { name: "the first file of its own", who: "owned", does: "save" },
  { name: "new directories", who: "deep", does: "save" },
  {
    name: "a file that others can read",
    before: put("old", 0o644),
    does: "save",
  },
  {
    name: "a file that may not be written",
    before: put("old", 0o400),
    does: "save",
  },
  {
    name: "a directory that may not be written",
    before: (dir) => mkdirSync(dir, { mode: 0o500 }),
    does: "save",
  },
  {
    name: "a directory in place of the file",
    before: (_dir, file) => mkdirSync(join(file, "x"), { recursive: true }),
    does: "save",
  },
  {
    name: "a file in place of the directory",
    before: (dir) => writeFileSync(dir, "x"),
    does: "save",
  },
  { name: "a file", before: put(SAVED, 0o600), does: "remove" },
  { name: "no file", does: "remove" },
  {
    name: "a directory in its place",
    before: (_dir, file) => mkdirSync(file, { recursive: true }),
    does: "remove",
  },
];

/** Everything under a directory: names, rights and texts. */
function contents(dir: string): unknown {
  if (!existsSync(dir)) return null;
  const stat = statSync(dir);
  const mode = (stat.mode & 0o777).toString(8);
  if (!stat.isDirectory()) {
    chmodSync(dir, 0o600);
    return [mode, readFileSync(dir, "utf8")];
  }
  chmodSync(dir, 0o700);
  const names = readdirSync(dir).sort();
  return [
    mode,
    Object.fromEntries(names.map((n) => [n, contents(join(dir, n))])),
  ];
}

async function compareFiles(): Promise<boolean> {
  const report = new Report();
  await inTemp(async (temp) => {
    const at = (side: string, i: number, c: FileCase) =>
      join(temp, `${side}${i}`, ...(c.who === "deep" ? ["a", "b"] : []));
    // Both name the file alike, or the scenes would not even be found.
    const prepare = (side: string) =>
      FILE_CASES.map((c, i) => {
        const dir = at(side, i, c);
        c.before?.(dir, join(dir, fileName(c)));
        return dir;
      });
    const theirs: string[] = [];
    for (const [i, dir] of prepare("ts").entries()) {
      const c = FILE_CASES[i]!;
      const store =
        c.who === "owned"
          ? embodiedMemory(dir, URL_, "token")
          : hostedMemory(dir, "agent_a_b");
      let said: string;
      try {
        if (c.does === "load") {
          const {
            version,
            episodes,
            sightings,
            people,
            conversations,
            experience,
          } = await store.load();
          said = JSON.stringify({
            version,
            episodes,
            sightings,
            people,
            conversations,
            experience,
          });
        } else if (c.does === "save") {
          await store.save(MEMORY);
          said = "saved";
        } else {
          await hostedMemory(dir, "agent_a_b").remove();
          said = "removed";
        }
      } catch (error) {
        const { message } = error as Error;
        said = message === "PLAYER_MEMORY_UNREADABLE" ? message : "failed";
      }
      theirs.push(JSON.stringify([said, contents(join(temp, `ts${i}`))]));
    }
    const script = new Script();
    for (const [i, dir] of prepare("blood").entries()) {
      const c = FILE_CASES[i]!;
      script
        .op("H")
        .list([dir, c.who === "owned" ? URL_ : "", c.does, SAVED], (t) =>
          script.text(t)
        );
    }
    await askBlood(script, (out) => {
      for (const [i, c] of FILE_CASES.entries()) {
        const said = JSON.stringify([
          out.text(),
          contents(join(temp, `blood${i}`)),
        ]);
        report.add(
          `files (${c.does})`,
          said === theirs[i]
            ? null
            : `${c.name}: ${theirs[i]!}\n    Blood: ${said}`
        );
      }
    });
    assert.equal(theirs[0], JSON.stringify([EMPTY, null]));
  });
  return report.print();
}

/** The name that TypeScript gives the file. */
function fileName(c: FileCase): string {
  const url = JSON.stringify([URL_, "token"]);
  const hash = (text: string) =>
    new Bun.CryptoHasher("sha256").update(text).digest("hex");
  return c.who === "owned"
    ? `${hash(url)}.json`
    : `hosted-${hash("agent_a_b")}.json`;
}

// ── Branches ───────────────────────────────────────────────────────────────

/** The sources that Blood ports here. */
const PORTED = [
  "controller",
  "defense",
  "footing",
  "interaction",
  "memory",
  "pause",
  "perception",
  "role",
  "skills",
  "social",
  "transport",
  "vision",
];

/** Blocks that no case can reach, by what stands around `>>>`, where they begin. */
const UNREACHABLE: [string, string[]][] = [
  [
    "Each run has a controller of its own.",
    ['if (this.snapshot) >>> throw new Error("CONTROLLER_ALREADY_RUNNING")'],
  ],
  [
    "The same was checked before at the same instant, without waiting in between.",
    [
      "= outcome.recheck; if (window.closed) >>> break;",
      'if (Date.now() >= deadline) >>> throw new Error("JEV_STALE")',
      "continue; } } if (window.closed) >>> break;",
      'if (signal.aborted) >>> throw new Error("CANCELLED")',
      'if (remaining <= 0) >>> throw new Error("JEV_STALE")',
      "|| signal.aborted || now >= deadline) >>> return;",
    ],
  ],
  [
    "Only for a value that is thrown and is no error, or a service that answers with nothing.",
    [
      'error.message >>> : "JEV_UNAVAILABLE"',
      'error.message >>> : ""',
      'if (!poll) >>> throw new Error("INVALID_DECISION")',
      '? reason : "PLAYER_UNAVAILABLE"); }>>> ',
    ],
  ],
  [
    "Only asked after the health was seen to be low.",
    [
      "canCounter && inReach && (v.health >>> ?? 0",
      "|| this.proactive && (v.health >>> ?? 0",
    ],
  ],
];

/** Lists what the cases never reach in the TypeScript sources. */
function branches(): Promise<boolean> {
  return inTemp(async (dir) => {
    const file = join(dir, "asks.jsonl");
    const writer = Bun.file(file).writer();
    for (const part of ["parts", "runs", "recorded"])
      for (const { op, args } of await asksOf(part))
        void writer.write(`${JSON.stringify([op, args])}\n`);
    await writer.end();
    const script = await bundled("embodied-branches", dir, "node");
    const child = Bun.spawn(["node", script, file], { stderr: "inherit" });
    const said = await new Response(child.stdout).text();
    assert.equal(await child.exited, 0);
    const { files, missed } = JSON.parse(said) as Coverage;
    let clean = true;
    for (const name of PORTED) {
      const path = Object.keys(files).find((f) =>
        f.endsWith(`src/controller/embodied/${name}.ts`)
      )!;
      const { functions, reached } = files[path]!;
      const own = missed
        .filter((m) => m.file === path)
        .map((m) => `${m.before}>>> ${m.text}`);
      const open = own.filter(
        (m) => !UNREACHABLE.some(([, all]) => all.some((u) => m.includes(u)))
      );
      clean &&= open.length === 0;
      console.log(
        `${name}.ts: ${reached} of ${functions} functions, ${own.length - open.length} blocks that no case can reach, ${open.length} others not reached`
      );
      for (const m of open) console.log(`  ..${m.slice(0, 230)}`);
    }
    return clean;
  });
}

const PARTS = ["parts", "runs", "recorded", "pictures", "files", "tool"];
/** Runs each part in a process of its own, and prints their reports in order. */
function everything(): Promise<boolean> {
  return buildDriver(async (path) => {
    const ends = await Promise.all(
      PARTS.map(async (part) => {
        const child = Bun.spawn(
          [
            process.execPath,
            import.meta.path,
            ...process.argv.slice(2),
            `--part=${part}`,
          ],
          {
            env: { ...process.env, [DRIVER]: path },
            stdout: "pipe",
            stderr: "pipe",
          }
        );
        const said = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { said: said.join(""), code: await child.exited };
      })
    );
    for (const { said } of ends) console.log(said.trimEnd());
    return ends.every((e) => e.code === 0);
  });
}

const special = {
  branches,
  files: compareFiles,
  tool: compareTool,
  pictures: comparePictures,
}[PART ?? ""];
const clean = await (special?.() ?? (PART ? compare(PART) : everything()));
process.exit(clean ? 0 : 1);
