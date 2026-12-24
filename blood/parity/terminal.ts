/**
 * Runs a program that is a client of a bridge, with a proxy between the two, for controller.ts and
 * embodied-command.ts. The proxy writes down what the program sends, and can send it a signal, keep an
 * answer back or break it at any message.
 */
import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Side, UUID } from "./agent-bridges.js";
import type { FakeJev, Heard } from "./jev-service.js";
import { servers } from "./ports.js";
import type { JsonObject } from "./two-bridges.js";

const GUARD = resolve(import.meta.dir, "controller-fetch.ts");
/** The key of the fake decision service. */
export const KEY = "parity-key";

export type Program = "TypeScript" | "Blood";
/** How to start each program, before its arguments. */
export const programs = (
  driver: string,
  word: "controller" | "embodied"
): Record<Program, string[]> => ({
  TypeScript: [
    process.execPath,
    "--preload",
    GUARD,
    resolve(
      import.meta.dir,
      word === "controller"
        ? "../../src/controller/cli.ts"
        : "../../src/controller/embodied/cli.ts"
    ),
  ],
  Blood: [driver, word],
});

/** What the proxy does with a message, before or instead of asking the bridge. */
export interface Trouble {
  /** Signals for the program, one after the other, before anything else. */
  signals?: NodeJS.Signals[];
  /** Asks the bridge only after so many milliseconds. */
  wait?: number;
  /** Never answers, but lets the bridge work. */
  silent?: true;
  /** Closes the connection instead of answering. */
  drop?: true;
  /** Answers this instead: a status, a type and a text. */
  reply?: [number, string, string];
  /** Changes the text of the answer. */
  edit?: (text: string) => string;
}

export interface Sent {
  path: string;
  headers: Record<string, string>;
  body: JsonObject;
  /** Whether the program hung up before the answer. */
  left?: true;
}
export interface Ended {
  /** When its first message came, on the steady clock. */
  began: number | undefined;
  /** The exit status, as a shell has it. */
  status: number;
  out: string;
  err: string;
  sent: Sent[];
  questions: Array<{ headers: string[]; body: JsonObject }>;
  /** The port of the proxy, which addresses may name. */
  port: number;
}
export interface Options {
  command: string[];
  /** The port of the bridge. */
  port: number;
  jev: FakeJev;
  /** Settings of the program. PORT stands for the port of the proxy. */
  env: Record<string, string>;
  /** What the proxy does at the n-th message, from 0. */
  trouble?: ((n: number, body: JsonObject) => Trouble | undefined) | undefined;
  /** Answers the n-th question, from 1. */
  answer: (
    n: number,
    heard: Heard,
    signal: (list: NodeJS.Signals[]) => Promise<void>
  ) => Promise<string | undefined>;
  cwd?: string;
  /** Happens once the port of the proxy is known. */
  starting?: (port: number) => unknown;
  /** Goes on beside the program, and may send it signals. */
  during?: (signal: (list: NodeJS.Signals[]) => Promise<void>) => Promise<void>;
}

/** What each HTTP library adds for itself. */
const OWN_HEADERS = [
  "user-agent",
  "accept-encoding",
  "connection",
  "host",
  "content-length",
];

export async function runTerminal(o: Options): Promise<Ended> {
  o.jev.heard.length = 0;
  let kill: ((signal: NodeJS.Signals) => void) | undefined;
  const signal = async (list: NodeJS.Signals[]) => {
    for (const one of list) {
      kill!(one);
      // Two signals at once would be one.
      await Bun.sleep(150);
    }
  };
  let asked = 0;
  o.jev.answer = (heard) => o.answer(++asked, heard, signal);
  const sent: Sent[] = [];
  let began: number | undefined;
  const release = new AbortController();
  const proxy = createServer((request, response) => {
    void serve(request, response);
  });
  const serve = async (request: IncomingMessage, response: ServerResponse) => {
    began ??= performance.now();
    let text = "";
    for await (const part of request.setEncoding("utf8"))
      text += part as string;
    const headers = { ...request.headers } as Record<string, string>;
    const forward = new Headers(headers);
    for (const name of OWN_HEADERS) delete headers[name];
    const body = JSON.parse(text) as JsonObject;
    const message: Sent = { path: request.url!, headers, body };
    const n = sent.push(message) - 1;
    const left = new AbortController();
    response.on("close", () => {
      if (response.writableEnded || request.socket.errored) return;
      message.left = true;
      left.abort();
    });
    const t = o.trouble?.(n, body);
    if (t?.signals) await signal(t.signals);
    if (t?.wait) await Bun.sleep(t.wait);
    const finish = (status: number, type: string, said: string) =>
      response.writeHead(status, { "Content-Type": type }).end(said);
    if (t?.drop) {
      response.removeAllListeners("close");
      return void request.socket.destroy();
    }
    if (t?.reply) return finish(...t.reply);
    forward.set("host", `127.0.0.1:${o.port}`);
    forward.delete("accept-encoding");
    const answer = await fetch(`http://127.0.0.1:${o.port}${request.url!}`, {
      method: "POST",
      headers: forward,
      body: text,
      signal: AbortSignal.any([left.signal, release.signal]),
    }).then(
      async (a) => ({ a, said: await a.text() }),
      () => undefined
    );
    // The program is gone, or it stays without an answer.
    if (!answer || t?.silent) return;
    const { a, said } = answer;
    return finish(
      a.status,
      a.headers.get("content-type") ?? "",
      t?.edit ? t.edit(said) : said
    );
  };
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const { port } = proxy.address() as AddressInfo;
  o.starting?.(port);
  try {
    const child = Bun.spawn(o.command, {
      ...(o.cwd ? { cwd: o.cwd } : {}),
      env: {
        PATH: process.env["PATH"]!,
        HOME: process.env["HOME"]!,
        TYPESAFE_API_KEY: KEY,
        // On Linux, Bun would keep its cache of compiled files in the home directory, which is compared.
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(tmpdir(), "blood-parity-cache"),
        PARITY_JEV_URL: `http://127.0.0.1:${o.jev.port}/v1/systemone`,
        ...Object.fromEntries(
          Object.entries(o.env).map(([key, value]) => [
            key,
            value.replace("PORT", String(port)),
          ])
        ),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 90_000,
    });
    servers.add(child);
    kill = (one) => child.kill(one);
    void o.during?.(signal);
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const code = await child.exited;
    servers.delete(child);
    release.abort();
    await Bun.sleep(30);
    const questions = o.jev.heard.map(({ headers, body }) => ({
      headers: [headers["authorization"]!, headers["content-type"]!],
      body: JSON.parse(body) as JsonObject,
    }));
    const status = child.signalCode
      ? 128 + (child.signalCode === "SIGINT" ? 2 : 15)
      : code;
    return { began, status, out, err, sent, questions, port };
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
}

/** Fails when a program shows what it must keep to itself. */
export function assertDiscreet(texts: string[], secrets: string[]): void {
  for (const secret of [KEY, "SECRET-IN-BODY", ...secrets])
    for (const text of texts)
      assert(!text.includes(secret), `${secret} got out: ${text}`);
}

/** The tasks about characters that a pack got, without renewals, which come from a timer. */
export const tasksOf = (side: Side): JsonObject[] =>
  side.pack.seen
    .filter(({ task }) => task.type === "agentOp" && task.op !== "lease")
    .map(({ task }) => {
      const { id: _id, ...plain } = task as unknown as JsonObject;
      return { ...plain, text: JSON.stringify(plain["input"]) };
    });

/** Random IDs by their first appearance, and times as such. `more` names further times. */
export function steady<T>(value: T, more: string[] = []): T {
  const ids = new Map<string, string>();
  const times = ["expires", "captured_at", "server_time", "elapsedMs"];
  const text = JSON.stringify({ value })
    .replace(UUID, (id) => {
      if (!ids.has(id)) ids.set(id, `ID${ids.size}`);
      return ids.get(id)!;
    })
    .replace(
      new RegExp(
        `(\\\\*"(?:${[...times, "expiresAt", ...more].join("|")})\\\\*":)\\d+(?:\\.\\d+)?`,
        "g"
      ),
      "$10"
    );
  return (JSON.parse(text) as { value: T }).value;
}
