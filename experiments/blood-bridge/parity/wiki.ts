/**
 * Compares the `minecraft_wiki` tool of both bridges, against a wiki on this machine that gives both
 * the same answers: usual, odd, broken, slow, oversized and redirected ones.
 *
 *     blood build -o bridge && bun parity/wiki.ts [path/to/bridge] [--part=NAME] [--seed=1]
 *
 * Both bridges ask for https://minecraft.wiki and check its certificate. They reach the fake wiki
 * because HTTPS_PROXY names a proxy of this script, and trust it because NODE_EXTRA_CA_CERTS names
 * its authority. The proxy connects to nothing else, so no request leaves the machine. It needs the
 * `openssl` command, 3.4 or later.
 *
 * The parts are independent. Without `--part` they run side by side, in processes of their own.
 * Every accepted difference is in KNOWN with its reason, and one that no longer shows up fails its
 * part.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import { isDeepStrictEqual } from "node:util";
import { difference, keptResult } from "./delivery.js";
import { option } from "./harness.js";
import {
  type Json,
  type JsonObject,
  type Pair,
  random,
  readRetained,
  rpc,
  type Side,
  startPair,
} from "./two-bridges.js";

const PARTS = [
  "answers",
  "broken",
  "slow",
  "random",
  "sequences",
  "hangups",
] as const;
type Part = (typeof PARTS)[number];

interface Result {
  /** What the wiki was asked, in order. */
  asked: Json[];
  /** Set when the arguments were refused. */
  invalid?: string;
  envelope?: JsonObject;
  /** The result as first given, when the whole was kept as a resource. */
  short?: JsonObject;
}

const messageOf = (r: Result): string =>
  (r.envelope?.["message"] as string | undefined) ?? "";

const ODD =
  "Minecraft Wiki search error: The wiki's answer has an unexpected form";
const FAILED = "Minecraft Wiki search error: MediaWiki API call failed: ";

/** Makes both results equal where the difference is the known one, or throws. */
interface Known {
  parts: Part[];
  reason: string;
  applies: (ts: Result, blood: Result) => boolean;
  settle: (ts: Result, blood: Result) => void;
}
const useMessage = (ts: Result, blood: Result) => {
  assert.equal(ts.envelope!["success"], false);
  ts.envelope!["message"] = messageOf(blood);
};
const KNOWN: Record<string, Known> = {
  oddShape: {
    parts: ["answers", "random"],
    reason:
      "When the wiki's JSON has a form that MediaWiki never gives, TypeScript reports its JavaScript engine's own error text. Blood says that the form is unexpected.",
    applies: (ts, blood) =>
      messageOf(blood) === ODD &&
      / is not (?:an object|a function|iterable)/.test(messageOf(ts)),
    settle: useMessage,
  },
  jsonWording: {
    parts: ["answers", "random"],
    reason:
      "When the wiki's answer is not JSON, both say so, but only TypeScript names the place as its JavaScript engine does. A page of HTML gives the same text on both.",
    applies: (ts, blood) =>
      messageOf(blood).startsWith(
        `${FAILED}JSON Parse error: Unable to parse JSON string`
      ) && messageOf(ts).startsWith(`${FAILED}JSON Parse error: `),
    settle: useMessage,
  },
  endless: {
    parts: ["answers"],
    reason:
      "A number of results that is too large for JavaScript is infinite to TypeScript, which then shows null. Blood shows 0.",
    applies: (ts, blood) => {
      const hits = (r: Result) => {
        const data = r.envelope?.["data"] as JsonObject | undefined;
        return (data?.["result"] as JsonObject | undefined)?.["totalHits"];
      };
      return hits(ts) === null && hits(blood) === 0;
    },
    settle: (ts, blood) => {
      const data = (r: Result) => r.envelope!["data"] as JsonObject;
      const result = data(ts)["result"] as JsonObject;
      result["totalHits"] = (data(blood)["result"] as JsonObject)["totalHits"]!;
    },
  },
  reasonPhrase: {
    parts: ["broken"],
    reason:
      "For a failed request, Blood names the usual reason for the status, because its HTTP library drops the one that the server gave.",
    applies: (ts) =>
      messageOf(ts).startsWith(`${FAILED}HTTP 404: Nothing here`),
    settle: (ts, blood) => {
      assert.match(messageOf(blood), /: HTTP 404: Not Found/);
      useMessage(ts, blood);
    },
  },
  cutGzip: {
    parts: ["broken"],
    reason:
      "When compressed data stops too early, TypeScript goes on with what came, and then fails because the JSON is not whole. Blood names the compressed data.",
    applies: (ts, blood) =>
      messageOf(blood).startsWith(`${FAILED}ZlibError fetching `) &&
      messageOf(ts).startsWith(`${FAILED}JSON Parse error: `),
    settle: useMessage,
  },
  oldTls: {
    parts: ["broken"],
    reason:
      "Blood speaks TLS 1.3 only, and TypeScript 1.2 as well. The wiki offers both.",
    applies: (ts, blood) =>
      messageOf(blood).startsWith(`${FAILED}TLS failed: `) &&
      ts.envelope?.["success"] === true,
    settle: (ts, blood) => {
      assert.deepEqual(blood.asked, []);
      Object.assign(ts, structuredClone(blood));
    },
  },
  downgrade: {
    parts: ["broken"],
    reason:
      "TypeScript follows a redirect from https to http. Blood refuses, because the answer could then come from anyone.",
    applies: (_, blood) =>
      /: A redirect to http:\S+ is not safe$/.test(messageOf(blood)),
    settle: (ts, blood) => {
      assert.equal(ts.envelope!["success"], true);
      Object.assign(ts, structuredClone(blood));
    },
  },
  tooLarge: {
    parts: ["broken"],
    reason:
      "Blood refuses an answer of more than 64 MiB. TypeScript reads any, whatever memory that takes.",
    applies: (_, blood) =>
      messageOf(blood) === `${FAILED}The answer has more than 67108864 bytes`,
    settle: (ts, blood) => {
      assert.equal(ts.envelope!["success"], true);
      Object.assign(ts, structuredClone(blood));
    },
  },
  stepProblem: {
    parts: ["sequences"],
    reason:
      "TypeScript shows zod's list of problems with a step, Blood one sentence.",
    applies: (ts) => messageOf(ts).startsWith("Invalid minecraft_wiki step: ["),
    settle: (ts, blood) => {
      assert.match(messageOf(blood), /^Invalid minecraft_wiki step: /);
      useMessage(ts, blood);
    },
  },
};
const seen = new Set<string>();

const seed = option("seed", 1);
let failures = 0;
let checks = 0;
function same(what: string, ts: unknown, blood: unknown): void {
  checks++;
  if (isDeepStrictEqual(ts, blood)) return;
  failures++;
  console.log(`MISMATCH ${what}${difference(ts, blood)}`);
}

/** Compares two results, but for the accepted differences. */
function compare(what: string, ts: Result, blood: Result): void {
  for (const [name, { applies, settle }] of Object.entries(KNOWN)) {
    if (isDeepStrictEqual(ts, blood) || !applies(ts, blood)) continue;
    seen.add(name);
    try {
      settle(ts, blood);
    } catch (error) {
      failures++;
      console.log(`MISMATCH ${what}, ${name}: ${String(error).slice(0, 600)}`);
      return;
    }
  }
  same(what, ts, blood);
}

const both = <T>({ ts, blood }: Pair, work: (side: Side) => Promise<T>) =>
  Promise.all([work(ts), work(blood)]);

// ── The wiki ───────────────────────────────────────────────────────────────

type Name = Side["name"];
interface Visit {
  socket: TLSSocket;
  side: Name;
  /** The path and query of the request. */
  path: string;
  /** Counts the requests of a call. */
  nth: number;
}
/** Sends an answer, or whatever else the wiki does. */
type Answer = (visit: Visit) => void;

/** The answers to a call, by the mark in its title or query. */
const answers = new Map<string, Answer[]>();
const asked = new Map<string, Json[]>();
let marks = 0;

const markOf = (text: string) => /~(\d+)~/.exec(text)?.[1] ?? "none";

function visited(socket: TLSSocket, side: Name, head: string): void {
  const [line, ...rest] = head.split("\r\n");
  const [method, path] = line!.split(" ") as [string, string];
  const headers = Object.fromEntries(
    rest.map((h) => {
      const colon = h.indexOf(":");
      return [h.slice(0, colon).toLowerCase(), h.slice(colon + 1).trim()];
    })
  );
  const mark = markOf(decodeURIComponent(path));
  const key = `${side} ${mark}`;
  const list = asked.get(key) ?? [];
  asked.set(key, list);
  const nth = list.length;
  // The headers that the tool sets. The others belong to the HTTP library.
  const { host, accept, "user-agent": agent } = headers;
  list.push({
    method: method!,
    path,
    host: host ?? null,
    accept: accept ?? null,
    agent: agent ?? null,
  });
  const plan = answers.get(mark);
  if (!plan) return void socket.destroy();
  plan[Math.min(nth, plan.length - 1)]!({ socket, side, path, nth });
}

/** Which certificate the next connections of all callers get, or what the proxy does instead. */
let door:
  | "good"
  | "other"
  | "self"
  | "expired"
  | "unknown"
  | "old"
  | "refuse"
  | "drop"
  | "silent"
  | "mute" = "good";

const listen = (server: Server): Promise<number> =>
  new Promise((done) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert(address && typeof address === "object");
      done(address.port);
    })
  );

/** Starts a wiki and a proxy to it for one bridge. Returns the address of the proxy. */
async function startWiki(side: Name, dir: string): Promise<string> {
  const ports = new Map<string, number>();
  const serve = async (name: string, files: string, options = {}) => {
    const server = createTlsServer(
      {
        cert: readFileSync(join(dir, `${files}.pem`)),
        key: readFileSync(join(dir, `${files}.key`)),
        ...options,
      },
      (socket) => {
        let head = "";
        socket.on("error", () => {});
        const more = (part: Buffer) => {
          head += part.toString("latin1");
          const end = head.indexOf("\r\n\r\n");
          if (end < 0) return;
          socket.off("data", more);
          socket.resume();
          visited(socket, side, head.slice(0, end));
        };
        socket.on("data", more);
      }
    );
    server.on("tlsClientError", () => {});
    ports.set(name, await listen(server));
  };
  await Promise.all([
    serve("good", "good"),
    serve("other", "other"),
    serve("self", "self"),
    serve("expired", "expired"),
    serve("unknown", "unknown"),
    serve("old", "good", { maxVersion: "TLSv1.2" }),
  ]);
  const proxy = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (head) => {
      const target = /^CONNECT (\S+) /.exec(head.toString())?.[1];
      if (door === "silent") return;
      if (door === "drop") return void socket.destroy();
      if (door === "refuse")
        return void socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      // The other host has a certificate of its own.
      const port =
        target === "minecraft.wiki:443"
          ? ports.get(door)
          : target === "example.org:443"
            ? ports.get("other")
            : undefined;
      if (door === "mute")
        return void socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (!port) return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      const wiki: Socket = connect(port, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
        socket.pipe(wiki);
        wiki.pipe(socket);
      });
      wiki.on("error", () => socket.destroy());
      wiki.on("close", () => socket.destroy());
      socket.on("close", () => wiki.destroy());
    });
  });
  return `http://127.0.0.1:${await listen(proxy)}`;
}

/** Makes an authority, and certificates that are good, for another host, or not to be trusted. */
async function makeCertificates(dir: string): Promise<void> {
  const openssl = async (...args: string[]) => {
    const child = Bun.spawn(["openssl", ...args], {
      cwd: dir,
      stdout: "ignore",
      stderr: "pipe",
    });
    const said = await new Response(child.stderr).text();
    assert.equal(await child.exited, 0, `openssl: ${said}`);
  };
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"];
  const authority = (name: string) =>
    openssl(
      "req",
      "-x509",
      ...key,
      "-nodes",
      "-days",
      "2",
      "-keyout",
      `${name}.key`,
      "-out",
      `${name}.pem`,
      "-subj",
      `/CN=Parity ${name}`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign"
    );
  await Promise.all([authority("ca"), authority("stranger")]);
  const leaf = (name: string, host: string, by: string, dates: string[]) =>
    openssl(
      "req",
      "-x509",
      ...key,
      "-nodes",
      ...dates,
      "-keyout",
      `${name}.key`,
      "-out",
      `${name}.pem`,
      "-subj",
      `/CN=${host}`,
      ...(by ? ["-CA", `${by}.pem`, "-CAkey", `${by}.key`] : []),
      "-addext",
      `subjectAltName=DNS:${host}`,
      "-addext",
      "basicConstraints=CA:FALSE",
      "-addext",
      "keyUsage=digitalSignature",
      "-addext",
      "extendedKeyUsage=serverAuth"
    );
  const now = ["-days", "1"];
  await Promise.all([
    leaf("good", "minecraft.wiki", "ca", now),
    leaf("other", "example.org", "ca", now),
    leaf("self", "minecraft.wiki", "", now),
    leaf("unknown", "minecraft.wiki", "stranger", now),
    leaf("expired", "minecraft.wiki", "ca", [
      "-not_before",
      "20240101000000Z",
      "-not_after",
      "20240201000000Z",
    ]),
  ]);
}

// ── Answers ────────────────────────────────────────────────────────────────

const CLOSE = "Connection: close\r\n";
/** Bytes as they are, and then the end of the connection. */
const raw =
  (...parts: Array<string | Uint8Array>): Answer =>
  ({ socket }) => {
    for (const part of parts) socket.write(part);
    socket.end();
  };
const page = (body: string | Uint8Array, more = ""): Answer =>
  raw(
    `HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\n${CLOSE}${more}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`,
    body
  );
const json = (value: Json): Answer => page(JSON.stringify(value));
const status = (line: string, more = "", body = ""): Answer =>
  raw(
    `HTTP/1.1 ${line}\r\n${CLOSE}${more}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  );
const later =
  (ms: number, answer: Answer): Answer =>
  (visit) =>
    void setTimeout(() => answer(visit), ms);
const redirect = (to: string, line = "302 Found") =>
  status(line, `Location: ${to}\r\n`);

const stone: Json = {
  batchcomplete: "",
  query: {
    pages: {
      "1207": {
        pageid: 1207,
        ns: 0,
        title: "Stone",
        extract:
          "Stone is a block.\n\n\n== Obtaining ==\nMine it.\nIn Bedrock Edition it differs.\nMore.\nLess.\nEnd.\nFar away.",
        fullurl: "https://minecraft.wiki/w/Stone",
        touched: "2026-12-01T00:00:00Z",
      },
    },
  },
};
const found: Json = {
  query: {
    searchinfo: { totalhits: 12, suggestion: "give commands" },
    search: [
      {
        ns: 0,
        title: "Commands/give",
        pageid: 1,
        size: 100,
        wordcount: 20,
        snippet:
          'The <span class="searchmatch">give</span> &quot;command&quot;  gives\n items',
        timestamp: "2026-01-01T00:00:00Z",
      },
      {
        title: "Forge",
        snippet: "A mod loader",
        size: 1,
        wordcount: 1,
        timestamp: "t",
      },
      {
        title: "Shield",
        snippet: "In Java Edition it blocks",
        size: 2,
        wordcount: 2,
        timestamp: "t",
      },
      {
        title: "Crafting",
        snippet: "Java Edition and Bedrock differ",
        size: 3,
        wordcount: 3,
        timestamp: "t",
      },
    ],
  },
};
const sections: Json = {
  parse: {
    title: "Stone",
    sections: [
      { index: "1", line: "Obtaining", anchor: "Obtaining", level: "2" },
      {
        index: "T-2",
        line: "<i>Data</i> values",
        anchor: "Data_values",
        level: "3",
      },
      { index: "3", line: "ÄRGER", anchor: "x", level: "2" },
    ],
  },
};
const sectionText = (text: string): Json => ({
  parse: { text: { "*": text } },
});

// ── Calls ──────────────────────────────────────────────────────────────────

interface Case {
  name: string;
  args: (mark: string) => JsonObject;
  answers: Answer[];
  tool?: string;
}

const search =
  (query = "give", focus?: string) =>
  (mark: string) => ({
    action: "search",
    query: `${query} ${mark}`,
    ...(focus ? { focus } : {}),
  });
const get =
  (action: string, section?: string, title = "Stone") =>
  (mark: string): JsonObject => ({
    action,
    page_title: `${title} ${mark}`,
    ...(section === undefined ? {} : { section }),
  });

/** Checks the times in a result, and leaves them out. */
function settleTimes(value: Json, started: number): Json {
  if (Array.isArray(value)) return value.map((v) => settleTimes(v, started));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, member]) => {
      // A small number is part of an answer, not a time of day.
      if (key === "timestamp" && typeof member === "number" && member > 1e12) {
        assert(member >= started - 2 && member <= Date.now() + 2, "timestamp");
        return [key, "NOW"];
      }
      if (key === "durationMs") return [key, "SOME"];
      return [key, settleTimes(member, started)];
    })
  );
}

async function call(
  side: Side,
  args: JsonObject,
  mark: string,
  tool = "minecraft_wiki"
): Promise<Result> {
  const started = Date.now();
  const reply = (await rpc(
    side,
    "tools/call",
    `"name":"${tool}","arguments":${JSON.stringify(args)},`
  )) as {
    isError?: boolean;
    structuredContent?: JsonObject;
    content: Array<{ type: string; text?: string }>;
  };
  const visits = asked.get(`${side.name} ${markOf(mark)}`) ?? [];
  let envelope = reply.structuredContent;
  if (!envelope) {
    const text = reply.content[0]!.text!;
    const start = `Input validation error: Invalid arguments for tool ${tool}: `;
    assert(text.startsWith(start), `${side.name}: ${text}`);
    // The scripts for the other tools compare the texts of refusals.
    return { asked: visits, invalid: "refused" };
  }
  assert.deepEqual(JSON.parse(reply.content[0]!.text!), envelope);
  assert.equal(reply.isError, envelope["success"] !== true);
  const kept = keptResult(envelope);
  if (kept) ({ envelope } = await readRetained(side, kept.uri));
  return {
    asked: visits,
    envelope: settleTimes(envelope, started) as JsonObject,
    ...(kept ? { short: settleTimes(kept.short, started) as JsonObject } : {}),
  };
}

async function runCase(pair: Pair, c: Case): Promise<void> {
  const mark = `~${++marks}~`;
  answers.set(String(marks), c.answers);
  const [a, b] = await both(pair, (side) =>
    call(side, c.args(mark), mark, c.tool)
  );
  compare(c.name, a, b);
}

/** Runs cases, several at a time. */
async function runAll(pair: Pair, cases: Case[], lanes: number) {
  const rest = [...cases];
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      for (let c = rest.shift(); c; c = rest.shift()) await runCase(pair, c);
    })
  );
}

// ── Part: answers ──────────────────────────────────────────────────────────

const withPage = (value: Json, id = "7"): Json => ({
  query: { pages: { [id]: value } },
});
const lines = (n: number, special: Record<number, string>) =>
  Array.from({ length: n }, (_, i) => special[i] ?? `line ${i}`).join("\n");

const pageAnswers: Record<string, Json> = {
  stone,
  missing: withPage({ title: "Nope", missing: "" }, "-1"),
  "missing as true": withPage({ title: "Nope", missing: true }),
  "missing as false": withPage({ title: "Yes", missing: false, extract: "a" }),
  "missing as null": withPage({ title: "Yes", missing: null }),
  "no pages": { query: { pages: {} } },
  "pages as a list": { query: { pages: [{ title: "L", extract: "b" }] } },
  "an empty list": { query: { pages: [] } },
  "no query": {},
  "query null": { query: null },
  "a page null": withPage(null),
  "a page as a number": withPage(5),
  "a page as text": withPage("Stone"),
  "only a title": withPage({ title: "T" }),
  "nothing at all": withPage({}),
  "title null": withPage({ title: null, extract: "x" }),
  "title a number": withPage({ title: 1.5e3, extract: "x" }),
  "extract empty": withPage({ title: "T", extract: "" }),
  "extract a number": withPage({ title: "T", extract: 7 }),
  "extract an object": withPage({ title: "T", extract: { b: 1, "2": 1.0 } }),
  "first by number": {
    query: {
      pages: { z: { title: "Z" }, "20": { title: "20" }, "3": { title: "3" } },
    },
  },
  "first by place": { query: { pages: { "-1": { title: "a" }, b: {} } } },
  "an error": { error: { code: "ratelimited", info: "Slow down" } },
  "an error with a code": { error: { code: "x1" } },
  "an error without words": { error: {} },
  "an error as text": { error: "no" },
  "an error with null": { error: { info: null, code: null } },
  "an error with a number": { error: { info: 0, code: 12 } },
  "an error with an object": { error: { info: { a: 1 } } },
  "error null": { error: null, ...(stone as JsonObject) },
  "error false": { error: false, ...(stone as JsonObject) },
  "error as empty text": { error: "", ...(stone as JsonObject) },
  "a syntax error": { error: { info: "syntax error near x" } },
  "a list": [1],
  "a number": 12,
  "a text": "abc",
  true: true,
  null: null,
  "long and plain": withPage({ title: "T", extract: "x".repeat(1500) }),
  "an emoji at the cut": withPage({
    title: "T",
    extract: `${"x".repeat(999)}😀 more`,
  }),
  "an emoji before the cut": withPage({
    title: "T",
    extract: `${"x".repeat(998)}😀 more`,
  }),
  "topics far apart": withPage({
    title: "T",
    extract: lines(40, { 0: "Syntax", 20: "BEDROCK EDITION", 39: "commands" }),
  }),
  "topics close together": withPage({
    title: "T",
    extract: lines(30, { 3: "syntax", 8: "Syntax", 10: "x", 14: "commands" }),
  }),
  "tags in the text": withPage({
    title: "T",
    extract:
      "a <b>bold</b> <> <<i>> x < y\nsyn<b></b>tax\n<never closed syntax",
  }),
  "windows lines": withPage({ title: "T", extract: "a\r\nsyntax\r\nb" }),
  "kelvin and dotted": withPage({
    title: "T",
    extract: "bedroc\u212a edition\nSYNTA\u0058\npocket ed\u0130tion",
  }),
  "large result": withPage({ title: "T", extract: "Größe 😀\n".repeat(9000) }),
};

const searchAnswers: Record<string, Json> = {
  found,
  nothing: { query: { searchinfo: { totalhits: 0 }, search: [] } },
  "no list": { query: { searchinfo: { totalhits: 4, suggestion: "a" } } },
  "list null": { query: { search: null, searchinfo: { totalhits: 4 } } },
  "list an object": { query: { search: {} } },
  "list a text": { query: { search: "abc" } },
  "no info": { query: { search: [{ title: "A", snippet: "b" }] } },
  "info null": {
    query: { search: [{ title: "A", snippet: "b" }], searchinfo: null },
  },
  "hits as text": {
    query: { search: [], searchinfo: { totalhits: "5", suggestion: "" } },
  },
  "no snippet": { query: { search: [{ title: "A" }] } },
  "no title": { query: { search: [{ snippet: "b" }] } },
  "nothing in it": { query: { search: [{}] } },
  "null in it": { query: { search: [null] } },
  "a number in it": { query: { search: [4] } },
  "snippet a number": { query: { search: [{ title: "A", snippet: 4 }] } },
  "no snippet for java": { query: { search: [{ title: "Java Edition" }] } },
  "odd marks": {
    query: {
      search: [
        "a<b",
        "a<>b<c>d",
        "&;x&&amp;y",
        "&never closed <b>x</b>",
        " \u00a0\u2003x\ufeff y\u3000",
        "&lt;b&gt;; ;",
        "",
        "<a>",
        "a &nbsp; b",
        "x\u200by\u0085z",
        "😀<b>😀</b>",
      ].map((snippet) => ({ title: "A", snippet })),
    },
  },
  words: {
    query: {
      search: [
        "Not Available In Bedrock",
        "java edition only",
        "JAVA EDITION",
        "java edition edu",
        "FABRIC",
        "Pocket Edition and java edition",
        "bedrock does not support",
        "java edition addon",
      ].flatMap((text) => [
        { title: text, snippet: "x" },
        { title: "x", snippet: text },
      ]),
    },
  },
  "words across": {
    query: { search: [{ title: "java edition", snippet: "only here" }] },
  },
};

const sectionAnswers: Record<string, [string, Json[]]> = {
  usual: ["obtaining", [sections, sectionText("<p>Mine <b>it</b></p>")]],
  "by anchor": ["data_V", [sections, sectionText("a\nsyntax\nb")]],
  "by part of a tag": ["<i>", [sections, sectionText("x")]],
  "other letters": ["ärger", [sections, sectionText("x")]],
  "not there": ["Usage", [sections]],
  "no sections": ["a", [{ parse: { sections: [] } }]],
  "no parse": ["a", [{}]],
  "sections null": ["a", [{ parse: { sections: null } }]],
  "sections an object": ["a", [{ parse: { sections: {} } }]],
  "no text": ["obtaining", [sections, {}]],
  "empty text": ["obtaining", [sections, sectionText("")]],
  "text a number": ["obtaining", [sections, { parse: { text: { "*": 4 } } }]],
  "text as text": ["obtaining", [sections, { parse: { text: "abc" } }]],
  "only tags": ["obtaining", [sections, sectionText("<p></p>")]],
  "an error then": ["obtaining", [sections, { error: { info: "gone" } }]],
  "an error first": ["obtaining", [{ error: { code: "missingtitle" } }]],
  "index a number": [
    "a",
    [
      { parse: { sections: [{ index: 4, line: "a", level: 2, anchor: "a" }] } },
      sectionText("x"),
    ],
  ],
  "index missing": [
    "a",
    [{ parse: { sections: [{ line: "a" }] } }, sectionText("x")],
  ],
  "anchor missing": ["b", [{ parse: { sections: [{ line: "a" }] } }]],
  "line missing": ["b", [{ parse: { sections: [{ anchor: "b" }] } }]],
  "line a number": ["4", [{ parse: { sections: [{ line: 4 }] } }]],
  "null in it": ["b", [{ parse: { sections: [null] } }]],
};

/** Bodies that JSON.stringify would not write. */
const bodies: Record<string, string> = {
  html: "<!DOCTYPE html><html></html>",
  "html after space": "\n  <html>",
  words: "Service down",
  half: '{"query":{"pages":{"1":{"ti',
  "two values": "{} {}",
  "trailing comma": '{"a":1,}',
  "only space": "  \n",
  empty: "",
  "a mark first": "\ufeff" + JSON.stringify(stone),
  "spaces around": ` \n${JSON.stringify(stone, null, 2)}\r\n `,
  "numbers written oddly":
    '{"query":{"search":[{"title":"A","snippet":"b","size":1.0,"wordcount":1e3,"timestamp":-0}],"searchinfo":{"totalhits":1E400}}}',
  "names twice":
    '{"query":{"pages":{"1":{"title":"a"},"1":{"title":"b","title":"c"}}}}',
  escapes:
    '{"query":{"pages":{"1":{"title":"\\u00e9\\/\\ud83d\\ude00","extract":"\\u0041\\t\\u2028"}}}}',
  "half a pair": '{"query":{"pages":{"1":{"title":"\\ud83d","extract":"x"}}}}',
  "a bad escape": '{"a":"\\x"}',
  "a raw control character": '{"a":"\u0001"}',
};

const invalidArgs: JsonObject[] = [
  {},
  { action: "search" },
  { action: "search", query: "" },
  { action: "search", query: 5 },
  { action: "search", query: "a", focus: "mobs" },
  { action: "search", query: "a", title: "b" },
  { action: "search", query: "a", x: 1 },
  { action: "get_page" },
  { action: "get_page", title: "" },
  { action: "get_page", page_title: "" },
  { action: "get_page", page_title: "", title: "" },
  { action: "get_page", page_title: "a", title: 1 },
  { action: "get_page", page_title: null, title: "a" },
  { action: "get_page", page_title: "a", section: "b" },
  { action: "get_page_summary", query: "a" },
  { action: "get_section", title: "a" },
  { action: "get_section", title: "a", section: "" },
  { action: "get_section", section: "a" },
  { action: "wait" },
  { action: "sequence" },
  { action: "sequence", steps: [] },
  { action: "sequence", steps: [{ type: "search" }] },
  { action: "sequence", steps: [{ type: "sequence", steps: [] }] },
  { action: "sequence", steps: [{ action: "search", query: "a" }] },
  { action: "sequence", steps: [{ type: "search", query: "a", action: "b" }] },
  { action: "sequence", steps: [{ type: "wait", wait_time: 61 }] },
  { action: "sequence", steps: [{ type: "wait" }], title: "a" },
  { action: "sequence", steps: [{ type: "get_page", title: "a", x: 1 }] },
];

async function written(pair: Pair): Promise<void> {
  const cases: Case[] = [];
  for (const [name, value] of Object.entries(pageAnswers))
    for (const action of ["get_page", "get_page_summary"])
      cases.push({
        name: `${action}: ${name}`,
        args: get(action),
        answers: [json(value)],
      });
  for (const [name, value] of Object.entries(searchAnswers))
    cases.push({
      name: `search: ${name}`,
      args: search(),
      answers: [json(value)],
    });
  for (const [name, [section, values]] of Object.entries(sectionAnswers))
    cases.push({
      name: `get_section: ${name}`,
      args: get("get_section", section),
      answers: values.map(json),
    });
  for (const [name, body] of Object.entries(bodies))
    for (const args of [get("get_page"), search()])
      cases.push({ name: `body: ${name}`, args, answers: [page(body)] });
  // What the wiki is asked, for each focus and for letters that need care in an address.
  for (const focus of [
    "commands",
    "blocks",
    "items",
    "entities",
    "mechanics",
    "bedrock_edition",
    "education_edition",
  ])
    cases.push({
      name: `focus ${focus}`,
      args: search("a", focus),
      answers: [json(found)],
    });
  for (const text of [
    "a+b c&d=e#f?g/h%20",
    "~!*'()-_.",
    "é😀\u0000\n\t",
    '"quoted" \\ back',
    "  spaces  ",
  ]) {
    cases.push({
      name: `letters ${JSON.stringify(text)}`,
      args: search(text),
      answers: [json(found)],
    });
    cases.push({
      name: `letters in a title ${JSON.stringify(text)}`,
      args: get("get_section", text, text),
      answers: [json(sections)],
    });
  }
  cases.push({
    name: "both titles",
    args: (mark) => ({
      action: "get_page",
      title: "Dirt",
      page_title: `Stone ${mark}`,
    }),
    answers: [json(stone)],
  });
  cases.push({
    name: "an empty page_title",
    args: (mark) => ({
      action: "get_section",
      title: `Dirt ${mark}`,
      page_title: "",
      section: "obtaining",
    }),
    answers: [json(sections), json(sectionText("x"))],
  });
  for (const args of invalidArgs)
    cases.push({
      name: `invalid ${JSON.stringify(args)}`,
      args: () => args,
      answers: [json(stone)],
    });
  await runAll(pair, cases, 12);
}

// ── Part: broken ───────────────────────────────────────────────────────────

const ok = `HTTP/1.1 200 OK\r\n${CLOSE}`;
const body = JSON.stringify(stone);
const chunk = (text: string) =>
  `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`;

async function broken(pair: Pair): Promise<void> {
  const plain = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () =>
      socket.end(`${ok}Content-Length: ${body.length}\r\n\r\n${body}`)
    );
  });
  const open = await listen(plain);
  const zipped = Bun.gzipSync(Buffer.from(body));
  const huge = (bytes: number) =>
    Bun.gzipSync(
      Buffer.from(
        JSON.stringify(withPage({ title: "T", extract: "x".repeat(bytes) }))
      )
    );
  const gzip = "Content-Encoding: gzip\r\n";
  const list: Record<string, Answer[]> = {
    closed: [({ socket }) => void socket.destroy()],
    ended: [({ socket }) => void socket.end()],
    "half a head": [raw("HTTP/1.1 200 OK\r\nContent-")],
    "half a body": [raw(`${ok}Content-Length: 5000\r\n\r\n${body}`)],
    chunks: [
      raw(
        `${ok}Transfer-Encoding: chunked\r\n\r\n`,
        chunk(body.slice(0, 9)),
        chunk(body.slice(9)),
        "0\r\n\r\n"
      ),
    ],
    "chunks that stop": [
      raw(`${ok}Transfer-Encoding: chunked\r\n\r\n${chunk('{"a":')}`),
    ],
    "no length": [raw(`${ok}\r\n${body}`)],
    "more than the length": [raw(`${ok}Content-Length: 2\r\n\r\n{} more`)],
    "no HTTP": [raw("hello\r\n\r\n")],
    "204": [raw(`HTTP/1.1 204 No Content\r\n${CLOSE}\r\n`)],
    "200 without a body": [status("200 OK")],
    "bytes that are no text": [
      page(
        Buffer.concat([
          Buffer.from('{"query":{"pages":{"1":{"title":"a'),
          Buffer.from([0xff, 0xc3, 0x28, 0xf0, 0x9f, 0x98]),
          Buffer.from('b","extract":"x"}}}}'),
        ])
      ),
    ],
    gzip: [page(zipped, gzip)],
    "gzip in two members": [
      page(
        Buffer.concat([
          Bun.gzipSync(Buffer.from(body.slice(0, 50))),
          Bun.gzipSync(Buffer.from(body.slice(50))),
        ]),
        gzip
      ),
    ],
    "gzip that is none": [page("hello", gzip)],
    "gzip cut short": [page(zipped.subarray(0, 60), gzip)],
    "20 MB": [page(huge(20_000_000), gzip)],
    "70 MB": [page(huge(70_000_000), gzip)],
    "404 with its own words": [status("404 Nothing here")],
    moved: [redirect("/w/api.php?moved=1~MARK~"), json(stone)],
    "moved elsewhere": [
      redirect("https://example.org/api.php?x=~MARK~"),
      json(stone),
    ],
    "moved by a name alone": [redirect("api2.php?x=~MARK~"), json(stone)],
    "moved without a place": [status("302 Found")],
    "moved to another scheme": [redirect("ftp://minecraft.wiki/x")],
    "moved to a host without a way": [redirect("https://elsewhere.test/x")],
    "moved to http": [redirect(`http://127.0.0.1:${open}/x`)],
    "moved 126 times": [
      ...Array.from({ length: 126 }, () => redirect("/again?x=~MARK~")),
      json(stone),
    ],
    "moved for ever": [redirect("/again?x=~MARK~")],
    "300 with a place": [redirect("/x?x=~MARK~", "300 Multiple Choices")],
    "304": [raw(`HTTP/1.1 304 Not Modified\r\n${CLOSE}\r\n`)],
  };
  for (const code of [301, 303, 307, 308])
    list[`moved with ${code}`] = [
      redirect("/w/api.php?x=~MARK~", `${code} Moved`),
      json(stone),
    ];
  for (const [code, words] of [
    [201, "Created"],
    [400, "Bad Request"],
    [401, "Unauthorized"],
    [403, "Forbidden"],
    [404, "Not Found"],
    [429, "Too Many Requests"],
    [500, "Internal Server Error"],
    [502, "Bad Gateway"],
    [503, "Service Unavailable"],
    [504, "Gateway Timeout"],
  ] as const)
    list[`status ${code}`] = [status(`${code} ${words}`, "", body)];
  // A redirect has to keep the mark by which the wiki knows the call.
  const cases = Object.entries(list).map(([name, steps]): Case => {
    let own = "";
    return {
      name,
      args: (mark) => {
        own = mark.slice(1, -1);
        return get("get_page")(mark);
      },
      answers: steps.map((answer): Answer => (visit) => {
        const { socket } = visit;
        const write = socket.write.bind(socket);
        socket.write = ((part: string | Uint8Array) =>
          write(
            typeof part === "string" ? part.replace("MARK", own) : part
          )) as typeof socket.write;
        answer(visit);
      }),
    };
  });
  await runAll(pair, cases, 8);
  // The state of the door is the same for all callers, so these come one by one.
  for (const state of [
    ...(["other", "self", "expired", "unknown", "old"] as const),
    ...(["refuse", "drop", "good"] as const),
  ]) {
    door = state;
    await runCase(pair, {
      name: `the way in: ${state}`,
      args: get("get_page"),
      answers: [json(stone)],
    });
  }
  plain.close();
}

// ── Part: slow ─────────────────────────────────────────────────────────────

async function slow(pair: Pair): Promise<void> {
  const half: Answer = ({ socket }) =>
    void socket.write(`${ok}Content-Length: 5000\r\n\r\n${body}`);
  const drip: Answer = ({ socket }) => {
    socket.write(`${ok}\r\n`);
    const timer = setInterval(() => socket.write(" "), 200);
    socket.on("close", () => clearInterval(timer));
  };
  const pieces: Answer = ({ socket }) => {
    const text = `${ok}Content-Length: ${body.length}\r\n\r\n${body}`;
    const send = (from: number) => {
      if (from >= text.length) return void socket.end();
      socket.write(text.slice(from, from + 40));
      setTimeout(() => send(from + 40), 60);
    };
    send(0);
  };
  const section = get("get_section", "obtaining");
  const cases: Record<string, [Case["args"], Answer[]]> = {
    "no answer": [get("get_page"), [() => {}]],
    "half an answer": [get("get_page"), [half]],
    "an answer without an end": [search(), [drip]],
    "an answer in pieces": [get("get_page"), [pieces]],
    ...Object.fromEntries(
      [6, 6.5, 7, 7.5].map((seconds): [string, [Case["args"], Answer[]]] => [
        `after ${seconds} seconds`,
        [get("get_page"), [later(seconds * 1000, json(stone))]],
      ])
    ),
    "after 9 seconds": [get("get_page"), [later(9000, json(stone))]],
    // The time counts for each question, and includes redirects.
    "5 seconds twice": [
      section,
      [later(5000, json(sections)), later(5000, json(sectionText("x")))],
    ],
    "the second too late": [section, [json(sections), () => {}]],
    "slow redirects": [
      get("get_page"),
      [
        later(5000, (visit) =>
          redirect(`/again?x=~${markOf(decodeURIComponent(visit.path))}~`)(
            visit
          )
        ),
      ],
    ],
  };
  const time = async (name: string, args: Case["args"], plan: Answer[]) => {
    const mark = `~${++marks}~`;
    answers.set(String(marks), plan);
    const [a, b] = await both(pair, async (side) => {
      const started = Date.now();
      const result = await call(side, args(mark), mark);
      return { result, took: Date.now() - started };
    });
    compare(name, a.result, b.result);
    checks++;
    if (Math.abs(a.took - b.took) < 700) return;
    failures++;
    console.log(`MISMATCH ${name} took ${a.took} and ${b.took} ms`);
  };
  // Blood reads the certificates of the system for the first question, which takes a while.
  await runCase(pair, {
    name: "the first",
    args: get("get_page"),
    answers: [json(stone)],
  });
  const speed = await both(pair, async (side) => {
    const times: number[] = [];
    for (let i = 0; i < 21; i++) {
      const started = performance.now();
      answers.set("0", [json(stone)]);
      await call(side, { action: "get_page", title: "~0~" }, "~0~");
      times.push(performance.now() - started);
    }
    return times.sort((a, b) => a - b)[10]!.toFixed(1);
  });
  console.log(`one question: TypeScript ${speed[0]} ms, Blood ${speed[1]} ms`);
  await Promise.all(
    Object.entries(cases).map(([name, [args, plan]]) => time(name, args, plan))
  );
  // A proxy that says nothing, and one behind which nobody answers.
  for (const state of ["silent", "mute"] as const) {
    door = state;
    await time(`the way in: ${state}`, get("get_page"), [json(stone)]);
  }
  door = "good";
}

// ── Part: random ───────────────────────────────────────────────────────────

const WORDS = [
  "bedrock",
  "Bedrock Edition",
  "Java Edition",
  "java edition only",
  "syntax",
  "Commands",
  "forge",
  "behavior pack",
  "edu",
  "a",
  "the",
  "é",
  "😀",
  "<b>",
  "</b>",
  "<",
  ">",
  "&amp;",
  "&",
  ";",
  "\n",
  "\n",
  "\n",
  "  ",
  "\u00a0",
  "\t",
  "\r",
  '"',
  "\\",
  "\u2028",
  "x".repeat(300),
];

async function randomCalls(pair: Pair): Promise<void> {
  const next = random(seed * 104_729);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const upTo = (n: number) => Math.floor(next() * (n + 1));
  const text = (most: number) =>
    Array.from({ length: upTo(most) }, () => pick(WORDS)).join(pick(["", " "]));
  const odd = (): Json =>
    pick<Json>([null, true, false, 0, 1, -2.5, "", "a", [], [1], {}, { a: 1 }]);
  const doc = (action: string, nth: number): Json => {
    if (action === "search")
      return {
        query: {
          searchinfo: {
            totalhits: upTo(5000),
            ...(next() < 0.3 ? { suggestion: text(3) } : {}),
          },
          search: Array.from({ length: upTo(5) }, () => ({
            title: text(3),
            snippet: text(12),
            size: upTo(99_999),
            wordcount: upTo(999),
            timestamp: "2026-01-01T00:00:00Z",
          })),
        },
      };
    if (action === "get_section")
      return nth
        ? sectionText(text(60))
        : {
            parse: {
              sections: Array.from({ length: upTo(6) }, (_, i) => ({
                index: String(i),
                line: text(3),
                anchor: text(2),
                level: "2",
              })),
            },
          };
    return {
      query: {
        pages: Object.fromEntries(
          Array.from({ length: 1 + upTo(2) }, () => [
            pick(["-1", "7", "12", "a", "4294967295", "007"]),
            {
              title: text(3),
              ...(next() < 0.1 ? { missing: "" } : {}),
              extract: text(80),
              fullurl: "https://minecraft.wiki/w/X",
              touched: "t",
            },
          ])
        ),
      },
    };
  };
  /** Changes or removes something in a document. */
  const mutate = (value: Json): Json => {
    if (value === null || typeof value !== "object" || next() < 0.15)
      return odd();
    const keys = Object.keys(value);
    if (!keys.length) return odd();
    const key = pick(keys);
    if (Array.isArray(value))
      return value.map((v, i) => (String(i) === key ? mutate(v) : v));
    const copy = { ...value };
    if (next() < 0.2) delete copy[key];
    else copy[key] = mutate(copy[key]!);
    return copy;
  };
  const cases = Array.from({ length: 700 }, (_, i): Case => {
    const action = pick([
      "search",
      "get_page",
      "get_page_summary",
      "get_section",
    ]);
    const chance = next();
    const plan = [0, 1].map((nth): Answer => {
      const value = doc(action, nth);
      if (chance < 0.5) return json(value);
      if (chance < 0.85) return json(mutate(value));
      const whole = JSON.stringify(value);
      // A body with a character missing, or cut off.
      const at = upTo(whole.length);
      return page(
        chance < 0.93
          ? whole.slice(0, at)
          : whole.slice(0, at) + whole.slice(at + 1)
      );
    });
    const question = text(5);
    const focus = pick([undefined, "commands", "education_edition", "items"]);
    const section = pick(["a", "é", "SYNTAX", "<", "bedrock"]);
    return {
      name: `random ${i}`,
      args:
        action === "search"
          ? search(question, focus)
          : get(
              action,
              action === "get_section" ? section : undefined,
              question
            ),
      answers: plan,
    };
  });
  await runAll(pair, cases, 16);
  // Arguments with something changed. Most are refused.
  const valid = [
    { action: "search", query: "a", focus: "items" },
    { action: "get_page", title: "a", page_title: "b" },
    { action: "get_section", title: "a", section: "b" },
    { action: "sequence", steps: [{ type: "get_page", title: "a" }] },
  ];
  answers.set("none", [json({})]);
  await runAll(
    pair,
    Array.from({ length: 150 }, (_, i): Case => {
      const args = mutate(structuredClone(pick(valid)) as Json);
      const given =
        args && typeof args === "object" && !Array.isArray(args) ? args : {};
      return {
        name: `mutated ${i} ${JSON.stringify(given)}`,
        args: () => given,
        answers: [],
      };
    }),
    1
  );
}

// ── Part: sequences ────────────────────────────────────────────────────────

/** Steps, each with a mark of its own, and the answers to them. */
interface Plan {
  steps: Array<[JsonObject, Answer[]]>;
  more?: JsonObject;
}

const PICTURE: Record<string, [JsonObject, Answer[]]> = {
  search: [{ type: "search", query: "give" }, [json(found)]],
  page: [{ type: "get_page", page_title: "Stone" }, [json(stone)]],
  title: [{ type: "get_page", title: "Stone" }, [json(stone)]],
  summary: [{ type: "get_page_summary", title: "Stone" }, [json(stone)]],
  section: [
    { type: "get_section", title: "Stone", section: "obtaining" },
    [json(sections), json(sectionText("<p>Mine it</p>"))],
  ],
  missing: [
    { type: "get_page", title: "Nope" },
    [json(pageAnswers["missing"]!)],
  ],
  failed: [
    { type: "search", query: "x" },
    [status("500 Internal Server Error")],
  ],
  "no title": [
    { type: "get_page", title: "Stone" },
    [json(pageAnswers["nothing at all"]!)],
  ],
  "empty title": [
    { type: "get_page_summary", title: "Stone" },
    [json(withPage({ title: "", extract: "a" }))],
  ],
  "long page": [
    { type: "get_page", title: "Stone" },
    [json(withPage({ title: "T", extract: "y".repeat(149) + "😀" + "z" }))],
  ],
  "long section": [
    { type: "get_section", title: "Stone", section: "obtaining" },
    [json(sections), json(sectionText("y".repeat(199) + "😀z"))],
  ],
  "section of tags": [
    { type: "get_section", title: "Stone", section: "obtaining" },
    [json(sections), json(sectionText("<p></p>"))],
  ],
  "many found": [
    { type: "search", query: "x", focus: "commands" },
    [
      json({
        query: {
          search: Array.from({ length: 5 }, (_, i) => ({
            ...(i === 1 ? {} : { title: `T${i}` }),
            snippet: "a",
          })),
        },
      }),
    ],
  ],
  wait: [{ type: "wait", wait_time: 0.05 }, []],
};

async function sequence(
  pair: Pair,
  name: string,
  plan: Plan,
  how: "own" | "arguments" | "inline"
): Promise<void> {
  const keys: string[] = [];
  const steps = plan.steps.map(([step, list]): JsonObject => {
    if (step["type"] === "wait") return step;
    const mark = `~${++marks}~`;
    keys.push(String(marks));
    answers.set(String(marks), list);
    const given = Object.fromEntries(
      Object.entries(step).map(([key, value]) =>
        ["query", "title", "page_title"].includes(key)
          ? [key, `${value as string} ${mark}`]
          : [key, value]
      )
    );
    if (how === "own") return given;
    if (how === "inline") return { tool: "minecraft_wiki", ...given };
    const { type, wait_time, on_error, retry_count, ...args } = given;
    const controls = { wait_time, on_error, retry_count };
    return {
      tool: "minecraft_wiki",
      arguments: { action: type!, ...args },
      ...Object.fromEntries(
        Object.entries(controls).filter(([, v]) => v !== undefined)
      ),
    } as JsonObject;
  });
  const [a, b] = await both(pair, async (side) => {
    const result = await call(
      side,
      how === "own" ? { action: "sequence", steps } : { steps },
      "",
      how === "own" ? "minecraft_wiki" : "sequence"
    );
    result.asked = keys.map((key) => asked.get(`${side.name} ${key}`) ?? []);
    return result;
  });
  compare(`${how} sequence, ${name}`, a, b);
}

async function sequences(pair: Pair): Promise<void> {
  const plans: Array<[string, Plan]> = Object.entries(PICTURE).map(
    ([name, step]) => [name, { steps: [step] }]
  );
  const with_ = (name: string, more: JsonObject): [JsonObject, Answer[]] => [
    { ...PICTURE[name]![0], ...more },
    PICTURE[name]![1],
  ];
  plans.push(
    ["all", { steps: Object.values(PICTURE) }],
    [
      "all, going on",
      {
        steps: Object.keys(PICTURE).map((n) =>
          with_(n, { on_error: "continue" })
        ),
      },
    ],
    ["stops", { steps: [PICTURE["missing"]!, PICTURE["page"]!] }],
    // A failed question may not be asked again, because nothing says that it is safe.
    [
      "again",
      {
        steps: [
          with_("failed", { on_error: "retry", retry_count: 2 }),
          PICTURE["page"]!,
        ],
      },
    ],
    [
      "a pause",
      { steps: [with_("page", { wait_time: 0.1 }), PICTURE["search"]!] },
    ]
  );
  const next = random(seed * 15_485_863);
  const names = Object.keys(PICTURE);
  for (let i = 0; i < 60; i++)
    plans.push([
      `random ${i}`,
      {
        steps: Array.from({ length: 1 + Math.floor(next() * 6) }, () =>
          with_(
            names[Math.floor(next() * names.length)]!,
            next() < 0.6 ? { on_error: "continue" } : {}
          )
        ),
      },
    ]);
  const work = plans.flatMap(([name, plan]) =>
    (["own", "arguments", "inline"] as const).map(
      (how) => () => sequence(pair, name, plan, how)
    )
  );
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let job = work.shift(); job; job = work.shift()) await job();
    })
  );
  // A step that the tool refuses, and one next to another tool.
  for (const step of [
    { tool: "minecraft_wiki", arguments: { action: "search" } },
    { tool: "minecraft_wiki", type: "get_page" },
    { tool: "minecraft_wiki", arguments: { action: "sequence", steps: [] } },
    { tool: "minecraft_wiki", type: "sequence", steps: [] },
  ]) {
    const args = {
      steps: [
        { tool: "world", arguments: { action: "get_time" } },
        step as JsonObject,
      ],
    };
    const [a, b] = await both(pair, (side) => call(side, args, "", "sequence"));
    compare(`refused step ${JSON.stringify(step)}`, a, b);
  }
  // Results that are too large for one reply.
  await sequence(
    pair,
    "large",
    {
      steps: Array.from({ length: 6 }, () => [
        { type: "get_page", title: "Stone" },
        [json(pageAnswers["large result"]!)],
      ]),
    },
    "arguments"
  );
}

// ── Part: hangups ──────────────────────────────────────────────────────────

/** Calls, and hangs up after so many milliseconds, or when the wiki is asked for the nth time. */
async function leave(
  side: Side,
  args: JsonObject,
  signal: AbortSignal
): Promise<string> {
  try {
    const response = await fetch(side.url, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${side.token}`,
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "minecraft_wiki",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "minecraft_wiki",
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "parity",
              version: "1",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    await response.text();
    return "answered";
  } catch (error) {
    if (signal.aborted) return "hung up";
    throw error;
  }
}

async function hangups(pair: Pair): Promise<void> {
  const calls: Record<string, [Case["args"], Answer[], number]> = {
    page: [get("get_page"), [json(stone)], 1],
    section: [
      get("get_section", "obtaining"),
      [json(sections), json(sectionText("x"))],
      2,
    ],
    steps: [
      (mark) => ({
        action: "sequence",
        steps: Array.from({ length: 3 }, (_, i) => ({
          type: "get_page",
          title: `P${i} ${mark}`,
        })),
      }),
      [json(stone)],
      3,
    ],
  };
  for (const [name, [args, plan, count]] of Object.entries(calls))
    for (let stage = 0; stage < count; stage++) {
      const mark = `~${++marks}~`;
      const clients = {
        TypeScript: new AbortController(),
        Blood: new AbortController(),
      };
      answers.set(
        String(marks),
        Array.from({ length: count }, (_, i): Answer => {
          const answer = plan[Math.min(i, plan.length - 1)]!;
          if (i !== stage) return answer;
          return (visit) => {
            clients[visit.side].abort();
            // The question goes on without the client.
            setTimeout(() => answer(visit), 80);
          };
        })
      );
      const [a, b] = await both(pair, async (side) => {
        const how = await leave(side, args(mark), clients[side.name].signal);
        await Bun.sleep(400);
        return { how, asked: asked.get(`${side.name} ${markOf(mark)}`) ?? [] };
      });
      same(`${name}, hang-up at question ${stage}`, a, b);
    }
  // Clients that leave at any time leave nothing behind.
  const next = random(seed * 7919);
  const crowd = Array.from({ length: 150 }, () => ({
    after: next() * 100,
    delay: next() * 60,
    args: next() < 0.5 ? get("get_page") : get("get_section", "obtaining"),
  }));
  const first = marks;
  for (const { delay } of crowd)
    answers.set(String(++marks), [
      later(delay, (visit) =>
        json(visit.path.includes("action=parse") ? sections : stone)(visit)
      ),
    ]);
  const left = await both(pair, (side) =>
    Promise.all(
      crowd.map(({ after, args }, i) =>
        leave(side, args(`~${first + 1 + i}~`), AbortSignal.timeout(after))
      )
    )
  );
  assert(left.every((all) => all.includes("hung up")));
  await Bun.sleep(500);
  // Many questions at once all get their answers, in about the time of one.
  const started = Date.now();
  await runAll(
    pair,
    Array.from({ length: 90 }, (_, i): Case => ({
      name: `crowd ${i}`,
      args: get("get_page"),
      answers: [later(500, json(stone))],
    })),
    90
  );
  const took = Date.now() - started;
  checks++;
  if (took > 4000) {
    failures++;
    console.log(`MISMATCH 90 questions at once took ${took} ms`);
  }
}

/** A bridge that is told to stop does not wait for the wiki. */
async function stopWhileAsking(pair: Pair, wait: number): Promise<void> {
  const mark = `~${++marks}~`;
  answers.set(String(marks), [() => {}]);
  const client = new AbortController();
  const pending = Promise.all(
    [pair.ts, pair.blood].map((side) =>
      leave(side, get("get_page")(mark), client.signal).catch(() => "ended")
    )
  );
  await Bun.sleep(wait);
  const started = Date.now();
  const { server } = pair;
  const ended = server.exited.then(() => Date.now() - started);
  await Promise.all([pair.stop(), server.kill("SIGTERM")]);
  checks++;
  const took = await ended;
  if (took > 4000) {
    failures++;
    console.log(`MISMATCH Blood took ${took} ms to stop`);
  }
  client.abort();
  await pending;
}

// ── Main ───────────────────────────────────────────────────────────────────

const WORK: Record<Part, (pair: Pair) => Promise<void>> = {
  answers: written,
  broken,
  slow,
  random: randomCalls,
  sequences,
  hangups,
};

const executable = resolve(
  process.argv.slice(2).find((a) => !a.startsWith("--")) ??
    resolve(import.meta.dir, "../bridge")
);
const chosen = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
const DIR = "PARITY_WIKI_CERTIFICATES";
const dir = process.env[DIR];
if (chosen && dir) {
  const name = PARTS.find((p) => p === chosen);
  assert(name, `no part ${chosen}`);
  const { error } = console;
  console.error = () => {}; // The TypeScript bridge logs every connection.
  const proxies = {
    TypeScript: await startWiki("TypeScript", dir),
    Blood: await startWiki("Blood", dir),
  };
  process.env["HTTPS_PROXY"] = proxies.Blood;
  const pair = await startPair(executable, {});
  process.env["HTTPS_PROXY"] = proxies.TypeScript;
  await WORK[name](pair);
  if (name === "hangups") {
    await stopWhileAsking(pair, 300);
    // A bridge may be told to stop before it has the certificates for its first question.
    for (const wait of [0, 5, 15, 40, 100, 250]) {
      process.env["HTTPS_PROXY"] = proxies.Blood;
      const next = await startPair(executable, {});
      process.env["HTTPS_PROXY"] = proxies.TypeScript;
      await stopWhileAsking(next, wait);
    }
  } else await pair.stop();
  console.error = error;
  for (const [key, { parts, reason }] of Object.entries(KNOWN)) {
    if (!parts.includes(name)) continue;
    console.log(`accepted: ${key}: ${reason}`);
    if (seen.has(key)) continue;
    failures++;
    console.log(`MISMATCH the difference ${key} no longer occurs`);
  }
  console.log(
    `${name}, seed ${seed}: ${checks} checks, ${failures} mismatches`
  );
  process.exit(failures ? 1 : 0);
}

const made = mkdtempSync(join(tmpdir(), "parity-wiki-"));
process.on("exit", () => rmSync(made, { recursive: true, force: true }));
await makeCertificates(made);
const { https_proxy: _a, no_proxy: _b, NO_PROXY: _c, ...env } = process.env;
const codes = await Promise.all(
  PARTS.filter((name) => !chosen || name === chosen).map(async (name) => {
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        executable,
        `--part=${name}`,
        `--seed=${seed}`,
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...env,
          [DIR]: made,
          // Bun reads this only when a process starts.
          NODE_EXTRA_CA_CERTS: join(made, "ca.pem"),
        },
      }
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    console.log(`${out}${err}`.trimEnd());
    return code;
  })
);
process.exit(codes.length && codes.every((code) => code === 0) ? 0 : 1);
