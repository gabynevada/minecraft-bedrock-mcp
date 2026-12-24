/**
 * Compares the policies of `agent_goal` in Blood with the TypeScript originals: plans, prompts,
 * request bodies, answers, turns, arguments and whole sessions, character by character.
 *
 *     bun parity/policies.ts [--part=plans|sessions|requests|client] [--seed=1] [--scale=1]
 *     bun parity/policies.ts --part=branches    # which branches of TypeScript the cases reach
 *     bun parity/policies.ts --part=speed
 *
 * Without a part it runs the first four at once, in under a minute. No part contacts the Jev service.
 *
 * KNOWN lists every accepted difference with its reason. One that no longer occurs is a failure.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { TlsOptions } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarness } from "../../tests/helpers/harness.js";
import { type JsonObject, rpc, type Side } from "./bridges.js";
import { exactAtan2 } from "./exact-trig.js";
import { option, Output, Report, Script, withDriver } from "./harness.js";
import { onFreePorts } from "./ports.js";
import {
  askTypeScript,
  CASES,
  type ClientCase,
  type Said,
} from "./jev-cases.js";
import { certificates, FakeJev, FLAWS } from "./jev-service.js";
import {
  type Ask,
  combatAsks,
  Luck,
  NOW,
  requestAsks,
  ruleAsks,
  serviceAsks,
  sessionAsks,
  simpleAsks,
  speedScenes,
  textAsks,
} from "./policy-cases.js";
import { original, timeOriginal } from "./policy-originals.js";

const SEED = option("seed", 1);
const SCALE = option("scale", 1);
const PART = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
const ROOT = join(import.meta.dir, "../..");

/** An accepted difference. `is` says whether it explains what Blood answered. */
interface Known {
  why: string;
  part: "requests" | "client";
  is?: (ask: Ask, ts: string, blood: string) => Promise<boolean> | boolean;
}
const KNOWN: Record<string, Known> = {
  arctangent: {
    why: "Bun takes Math.atan2 from the system, which rounds a few of them wrongly. Blood rounds them all correctly. Each case is asked again with an exact one, and must then be the same.",
    part: "requests",
    is: async (ask, _ts, blood) => {
      if (!"NCX".includes(ask.op)) return false;
      const usual = Math.atan2;
      Math.atan2 = exactAtan2;
      try {
        return numbered(await original(ask.op, ask.args)) === blood;
      } finally {
        Math.atan2 = usual;
      }
    },
  },
  "deep JSON": {
    why: "Blood's JSON reader stops at 128 levels and refuses the whole text. TypeScript reads on.",
    part: "requests",
    is: (ask, _ts, blood) =>
      ask.group === "JSON texts, odd" &&
      ask.args[0]!.startsWith("[".repeat(129)) &&
      blood.startsWith('{"bad":'),
  },
  "half a pair": {
    why: "A Blood string cannot hold half of a surrogate pair, so U+FFFD takes its place. JavaScript keeps it.",
    part: "requests",
    is: (_ask, ts, blood) =>
      ts !== blood && ts.replace(/\\ud[89a-f][0-9a-f]{2}/g, "\ufffd") === blood,
  },
  "long answers": {
    why: "Blood reads at most 8 MiB of an answer and calls a longer one invalid. TypeScript has no limit but the time.",
    part: "client",
  },
  "TLS 1.2": {
    why: "Blood's TLS speaks version 1.3 only.",
    part: "client",
  },
  "common name": {
    why: "Blood ignores the common name of a certificate, as RFC 9525 asks. Bun falls back to it when no other name is there.",
    part: "client",
  },
};

/** IDs are random on both sides, so they are numbered as they appear. */
function numbered(text: string): string {
  const ids = new Map<string, number>();
  return text.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g,
    (id) => {
      if (!ids.has(id)) ids.set(id, ids.size);
      return `ID${ids.get(id)}`;
    }
  );
}

/** Where two texts part. */
function difference(ts: string, blood: string): string {
  let at = 0;
  while (at < ts.length && ts[at] === blood[at]) at++;
  const from = Math.max(0, at - 90);
  return `at ${at}\n    TypeScript ..${ts.slice(from, at + 140)}\n    Blood      ..${blood.slice(from, at + 140)}`;
}

/** Both sides refuse the same arguments or the same broken JSON, each in its own words. */
const sameRefusal = (op: string, ts: string, blood: string) =>
  op === "G"
    ? ts.startsWith('{"refused":') && blood.startsWith('{"refused":')
    : op === "T" &&
      ts.startsWith('{"fault":"JSON') &&
      blood.startsWith('{"bad":');

async function compare(
  part: string,
  asks: Ask[],
  expected: string[]
): Promise<boolean> {
  const script = new Script();
  for (const { op, args } of asks)
    script.op(op).list(args, (a) => script.text(a));
  const report = new Report();
  const used = new Map<string, number>();
  await withDriver(
    "bridge.parity.policies.main",
    ["foundation", "policies"],
    async (run) => {
      const out = new Output(await run(script.bytes()));
      for (const [i, ask] of asks.entries()) {
        const ts = numbered(expected[i]!);
        const blood = numbered(out.text());
        if (ts === blood || sameRefusal(ask.op, ts, blood)) {
          report.add(ask.group, null);
          continue;
        }
        let known: string | undefined;
        for (const [name, k] of Object.entries(KNOWN))
          if (!known && (await k.is?.(ask, ts, blood))) known = name;
        if (known) used.set(known, (used.get(known) ?? 0) + 1);
        report.add(
          ask.group,
          known
            ? null
            : `${difference(ts, blood)}\n    asked ${ask.op} ${ask.args.join(" | ").slice(0, 1500)}`
        );
      }
      out.finish();
    },
    true
  );
  const clean = report.print();
  return tellKnown(part, used) && clean;
}

/** Prints the accepted differences, and says whether all of this part's occurred. */
function tellKnown(part: string, used: Map<string, number>): boolean {
  for (const [name, count] of used)
    console.log(`accepted: ${name}: ${count}. ${KNOWN[name]!.why}`);
  const gone = Object.keys(KNOWN).filter(
    (name) => KNOWN[name]!.part === part && !used.has(name)
  );
  for (const name of gone)
    console.log(`The accepted difference "${name}" no longer occurs.`);
  return gone.length === 0;
}

/** What the tests of the TypeScript controller ask, recorded while they run. */
async function recorded(): Promise<Ask[]> {
  const dir = mkdtempSync(join(tmpdir(), "policy-tests-"));
  const names = {
    C: "combat plans, from the tests",
    M: "follow, farm and retreat, from the tests",
    P: "request bodies, from the tests",
    R: "small rules, from the tests",
  };
  try {
    const files = [
      ["protect"],
      ["hunt", "combat-prompts", "tactical-prompts", "decision-budget"],
      ["controller", "agent-goals", "observation-policy"],
    ];
    const lists = await Promise.all(
      files.map(async (group, i) => {
        const file = join(dir, `${i}.jsonl`);
        const child = Bun.spawn(
          [
            process.execPath,
            "test",
            "--preload",
            join(import.meta.dir, "record-policies.ts"),
            ...group.map((name) => `tests/${name}.test.ts`),
          ],
          {
            cwd: ROOT,
            env: { ...process.env, POLICY_RECORD: file },
            stdout: "ignore",
            stderr: "pipe",
          }
        );
        const said = await new Response(child.stderr).text();
        assert.equal(await child.exited, 0, said);
        return (await Bun.file(file).text()).trim().split("\n");
      })
    );
    return lists.flat().map((line) => {
      const [op, args] = JSON.parse(line) as [keyof typeof names, string[]];
      return { group: names[op], op, args };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The random cases of a part. */
export function randomAsks(part: string): Ask[] {
  const l = new Luck(SEED * 1000 + part.length);
  const n = (count: number) => Math.ceil(count * SCALE);
  switch (part) {
    case "plans":
      return [
        ...combatAsks(l, n(24000)),
        ...simpleAsks(l, n(9000)),
        ...ruleAsks(l, n(3000)),
      ];
    case "sessions":
      return sessionAsks(l, n(2500));
    default:
      return [
        ...requestAsks(l, n(8000)),
        ...serviceAsks(l, n(4000)),
        ...textAsks(l, n(6000)),
      ];
  }
}

/** The description and the schema of the tool, as each bridge advertises them. */
async function compareSchema(): Promise<boolean> {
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
    theirs = tools.find((t) => t["name"] === "agent_goal")!;
  } finally {
    await harness.stop();
  }
  return compare(
    "schema",
    [{ group: "description and schema", op: "D", args: [] }],
    [JSON.stringify([theirs["description"], theirs["inputSchema"]])]
  );
}

async function comparePart(part: string): Promise<boolean> {
  const schema = part === "requests" ? await compareSchema() : true;
  const tests = part === "plans" ? recorded() : [];
  const asks = [...randomAsks(part), ...(await tests)];
  const expected: string[] = [];
  for (const { op, args } of asks) expected.push(await original(op, args));
  return (await compare(part, asks, expected)) && schema;
}

// ── The client ─────────────────────────────────────────────────────────────

/** Not a key of anything. It must not show up in any answer. */
const KEY = "sk-parity-not-a-real-key";

const withoutTime = (said: Said[], together: boolean) => {
  const all = said.map(([what, sent]) => JSON.stringify([what, sent]));
  // Requests of the same moment may come in any order.
  return together ? all.sort() : all;
};

async function compareClient(): Promise<boolean> {
  const report = new Report();
  const used = new Map<string, number>();
  const spoken: string[] = [];
  let slowest = 0;
  const dir = mkdtempSync(join(tmpdir(), "policy-client-"));
  const differs = (name: string) => used.set(name, (used.get(name) ?? 0) + 1);
  try {
    const { authority, leaves } = certificates(dir);
    await withDriver(
      "bridge.parity.jev.main",
      ["foundation", "jev"],
      async (run) => {
        const blood = async (
          base: string,
          trust: string,
          cases: ClientCase[]
        ): Promise<Said[][]> => {
          const text = new TextDecoder().decode(
            await run(
              new TextEncoder().encode(
                JSON.stringify({ base, key: KEY, trust, cases })
              )
            )
          );
          spoken.push(text);
          return text
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Said[]);
        };
        /** Starts a service for each client, asks both, and gives what came of it. */
        const both = async (
          tls: TlsOptions | undefined,
          trust: string,
          cases: ClientCase[]
        ) => {
          const [a, b] = [await FakeJev.start(tls), await FakeJev.start(tls)];
          const at = (s: FakeJev) =>
            tls ? `https://localhost:${s.port}` : `http://127.0.0.1:${s.port}`;
          const settings = trust.startsWith("-----") ? { ca: trust } : {};
          const fetchIt = ((url: string, init: RequestInit) =>
            fetch(url, {
              ...init,
              tls: settings,
            } as RequestInit)) as typeof fetch;
          const [ts, bl] = await Promise.all([
            askTypeScript(at(a), KEY, cases, fetchIt),
            blood(at(b), trust, cases),
          ]);
          a.stop();
          b.stop();
          return { ts, blood: bl, heard: [a, b] as const };
        };

        const { ts, blood: ours, heard } = await both(undefined, "none", CASES);
        for (const [i, c] of CASES.entries()) {
          const together = (c.crowd ?? 1) > 1 && !c.apart;
          const [want, got] = [ts[i]!, ours[i]!].map((s) =>
            withoutTime(s, together)
          ) as [string[], string[]];
          const same = JSON.stringify(want) === JSON.stringify(got);
          const long =
            c.path === "/big/9000000" &&
            got[0] === '["JEV_INVALID_RESPONSE",1]';
          if (!same && long) differs("long answers");
          report.add(
            "answers of the service",
            same || long
              ? null
              : `${JSON.stringify(c)}: ${want.join()} became ${got.join()}`
          );
          // An ended request must not linger.
          const limit = c.stopAfter ?? c.deadline ?? c.timeoutMs;
          if (limit !== undefined && !c.path.startsWith("/late"))
            slowest = Math.max(
              slowest,
              ours[i]![0]![2] -
                Math.max(0, limit < 100 && !c.stopAfter ? 100 : limit)
            );
        }
        const [a, b] = heard;
        const requests = (s: FakeJev) =>
          s.heard
            .map(({ path, method, headers, body }) => {
              const { authorization, "content-type": type } = headers;
              const images = headers["typesafe-danger-zone-images"];
              const id = /"earlier_first_person_view":"([^"]+)"/.exec(
                body
              )?.[1];
              const plain = id ? body.replaceAll(id, "ID") : body;
              return JSON.stringify([
                path,
                method,
                authorization,
                type,
                images,
                plain,
              ]);
            })
            .sort();
        const [theirs, mine] = [requests(a), requests(b)];
        for (let i = 0; i < Math.max(theirs.length, mine.length); i++)
          report.add(
            "requests on the wire",
            theirs[i] === mine[i] ? null : `${theirs[i]} became ${mine[i]}`
          );
        for (const s of heard) {
          report.add(
            "at most four at once",
            s.open.get("/late/60")!.most === 4 ? null : "another number"
          );
          report.add(
            "no redirect followed",
            s.open.has("/stolen") ? "the key went to another address" : null
          );
        }

        const one: ClientCase[] = [{ path: "/ok" }];
        const secure = async (name: string, tls: TlsOptions, trust: string) => {
          const r = await both(tls, trust, one);
          const [x, y] = [r.ts, r.blood].map(
            (s) => withoutTime(s[0]!, false)[0]!
          ) as [string, string];
          const refused = y === '["JEV_TRANSPORT_ERROR",1]';
          let problem = x === y ? null : `${x} became ${y}`;
          if (problem && refused && KNOWN[name]?.part === "client") {
            differs(name);
            problem = null;
          }
          // A refused certificate must not see the key.
          if (refused && r.heard[1].heard.length)
            problem = "it got the request";
          if (name === "none" && refused) problem = "a good one was refused";
          if (name !== "none" && !refused) problem = `not refused: ${y}`;
          report.add("certificates", problem && `${name}: ${problem}`);
        };
        for (const flaw of FLAWS)
          await secure(
            flaw === "no name but the common one" ? "common name" : flaw,
            leaves.get(flaw)!,
            authority
          );
        const good = leaves.get("none")!;
        await secure("TLS 1.2", { ...good, maxVersion: "TLSv1.2" }, authority);
        await secure("not known to the system", good, "system");

        // What the bridge itself uses goes to no address without a certificate, and to no local one.
        const local = await FakeJev.start();
        for (const base of [
          `http://127.0.0.1:${local.port}`,
          `https://127.0.0.1:${local.port}`,
        ]) {
          const said = await blood(base, "live", one);
          report.add(
            "only secure and public addresses",
            local.heard.length
              ? "it asked a local address"
              : said[0]![0]![0] === "JEV_TRANSPORT_ERROR"
                ? null
                : `it said ${JSON.stringify(said[0]![0])}`
          );
        }
        local.stop();
        const closed = `http://127.0.0.1:${local.port}`;
        const [x, y] = [
          (await askTypeScript(closed, KEY, one))[0]![0]![0],
          (await blood(closed, "none", one))[0]![0]![0],
        ];
        report.add(
          "no service",
          x === y ? null : `${JSON.stringify(x)} became ${JSON.stringify(y)}`
        );
      },
      true
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const all = spoken.join("");
  for (const secret of [KEY, "SECRET-IN-BODY"])
    report.add(
      "no secret in an answer",
      all.includes(secret) ? `${secret} was shown` : null
    );
  report.add(
    "ended requests",
    slowest < 150 ? null : `one took ${slowest} ms too long`
  );
  const clean = report.print();
  console.log(`the latest end of a request: ${slowest.toFixed(1)} ms after`);
  return tellKnown("client", used) && clean;
}

// ── Speed ──────────────────────────────────────────────────────────────────

const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** Times the policies on one thread, from the text of an observation to that of a request. */
async function speed(): Promise<void> {
  const rounds = 4000;
  const scenes = speedScenes();
  const script = new Script();
  for (const { goal, view } of scenes)
    script
      .op("Z")
      .list([String(rounds), goal, view, String(NOW)], (t) => script.text(t));
  await withDriver(
    "bridge.parity.policies.main",
    ["foundation", "policies"],
    async (run) => {
      const out = new Output(await run(script.bytes()));
      console.log("medians in microseconds, TypeScript -> Blood");
      for (const { name, goal, view } of scenes) {
        const times = timeOriginal(goal, view, rounds);
        const [read, plan, payload, size] = JSON.parse(out.text()) as number[];
        const show = (what: string, ts: number, ns: number) =>
          `${what} ${ts.toFixed(1)} -> ${(ns / 1000).toFixed(1)}`;
        console.log(
          `${name} (${view.length} bytes in, ${size} out): ${[
            show("read", median(times.read), read!),
            show("plan", median(times.plan), plan!),
            show("request", median(times.payload), payload!),
          ].join(", ")}`
        );
      }
    },
    true
  );
}

// ── Branches ───────────────────────────────────────────────────────────────

/** The sources whose code is ported, as far as it needs no managed player. */
const PORTED = [
  "policy",
  "behavior",
  "combat-facts",
  "hunt-policy",
  "protect-policy",
  "tactical",
  "tactical-prompts",
  "shield-followup",
  "observation-policy",
  "decision-budget",
  "decision-scheduler",
  "jev",
];

/** Blocks that no case can reach, by what stands around `>>>`, where they begin. */
const UNREACHABLE: [string, string[]][] = [
  [
    "Another check in the same function always comes first.",
    [
      // Only plans ask who threatens a shield, and they have an assignment.
      "assignment?.events >>> ?? []",
      // Contact always leaves something to do.
      'if (!names.length) >>> return { branches, questions, state: {}, reason: "NO_SAFE_STEP"',
      // A step towards the ward always keeps to the leash.
      "(withinLeash(side) >>> || separation > goal.max_chase_distance",
      // Recovery is the first branch, so it is never sorted before another.
      'a === "recover" >>> ? 1',
    ],
  ],
  [
    "Plans always have a branch for each activity, and every behavior has a kind and a style.",
    [
      "plan.branches[branch] >>> ?? {}",
      "plan.questions[activity.choice]?.options >>> ?? {}",
      'action.choice)) >>> throw new Error("INVALID_DECISION")',
      "input.behavior?.kind >>> ?? input.action",
      '?? input.behavior.style >>> ?? "unknown"',
      'JSON.stringify(context) >>> ?? "null"',
    ],
  ],
  [
    "Only for a value that is thrown and is no error.",
    [
      'e.message >>> : "CONTROLLER_UNAVAILABLE"',
      'e.message >>> : "JEV_UNAVAILABLE"',
    ],
  ],
  [
    "A goal always observes before it does anything else.",
    ["{ observation_id: this.observationId } >>> : {}"],
  ],
  [
    "Only a protection has a gap to follow up, and only a living character is observed.",
    [
      "return v.protection ? facts >>> : undefined",
      "(view.protection >>> ?? view.hunt",
      "= view.protection >>> ?? view.hunt",
      'view.self.lifecycle !== "alive" >>> ? "not_alive"',
    ],
  ],
  [
    "Only when the goal is stopped or time runs out between two lines that run at once.",
    [
      "if (signal.aborted) >>> { resolve(); return; }",
      'if (this.o.signal.aborted) >>> throw new Error("REQUEST_CANCELLED")',
      "cleanup: >>> () => {}",
      "if (index < 0) >>> return;",
      'if (waiter.signal.aborted) >>> this.remove(waiter, "CANCELLED")',
      "if (signal.aborted) >>> abort.abort()",
      'if (signal.aborted) >>> throw new Error("CANCELLED")',
      'if (abort.signal.aborted) >>> throw new Error("JEV_TIMEOUT")',
      'Date.now() >= context.deadline) >>> throw new Error("JEV_STALE")',
    ],
  ],
  [
    "The scripts always bring a key and an address of their own. The configuration cases ask without a key.",
    [
      'if (!options.apiKey) >>> throw new Error("TYPESAFE_API_KEY_REQUIRED")',
      "(this.options.fetch >>> ?? fetch",
      '"JEV_TRANSPORT_ERROR"); }>>> ',
    ],
  ],
];

/** Lists what the cases never reach in the TypeScript sources. */
async function branches(): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "policy-branches-"));
  try {
    const asks = [
      ...["plans", "sessions", "requests"].flatMap(randomAsks),
      ...(await recorded()),
    ];
    const file = join(dir, "asks.jsonl");
    const writer = Bun.file(file).writer();
    for (const a of asks)
      void writer.write(`${JSON.stringify([a.op, a.args])}\n`);
    await writer.end();
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "policy-branches.ts")],
      target: "node",
      outdir: dir,
    });
    assert(built.success, built.logs.map((l) => l.message).join("\n"));
    const service = await FakeJev.start();
    const child = Bun.spawn(
      [
        "node",
        join(dir, "policy-branches.js"),
        file,
        `http://127.0.0.1:${service.port}`,
      ],
      { stderr: "inherit" }
    );
    const said = await new Response(child.stdout).text();
    assert.equal(await child.exited, 0);
    service.stop();
    const { files, missed } = JSON.parse(said) as {
      files: Record<string, { functions: number; reached: number }>;
      missed: { file: string; before: string; text: string }[];
    };
    let clean = true;
    for (const name of PORTED) {
      const path = Object.keys(files).find((f) =>
        f.endsWith(`src/controller/${name}.ts`)
      );
      if (!path) continue;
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs each part in a process of its own, and prints their reports in order. */
async function everything(): Promise<boolean> {
  const parts = ["plans", "sessions", "requests", "client"].map((part) =>
    Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        ...process.argv.slice(2),
        `--part=${part}`,
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
      }
    )
  );
  const ends = await Promise.all(
    parts.map(async (p) => ({
      said:
        (await new Response(p.stdout).text()) +
        (await new Response(p.stderr).text()),
      code: await p.exited,
    }))
  );
  for (const { said } of ends) console.log(said.trimEnd());
  return ends.every((e) => e.code === 0);
}

const run = {
  branches,
  speed: async () => {
    await speed();
    return true;
  },
  client: compareClient,
}[PART ?? ""];
const clean = await (run?.() ?? (PART ? comparePart(PART) : everything()));
process.exit(clean ? 0 : 1);
