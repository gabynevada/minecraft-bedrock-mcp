/**
 * The TypeScript bridge and the Blood bridge side by side with managed players, for agents.ts and
 * goals.ts: how to start and stop them, who calls them, and how to ask them something.
 */
import assert from "node:assert/strict";
import { MinecraftPackMCPServer } from "../../../src/server-pack.js";
import { AgentPack, AgentWorld } from "./agent-world.js";
import { onFreePorts, startNative } from "./ports.js";
import type { JsonObject, Setup } from "./two-bridges.js";

// ── Bridges ────────────────────────────────────────────────────────────────

/** Callers: an endpoint and a token, and maybe a controller and a profile of their own. */
export interface Who {
  path: string;
  token: string;
  controller?: string;
  profile?: string;
}
export const ADMIN: Who = { path: "/mcp", token: "parity-admin" };
export const TEAM: Who = { path: "/mcp/agent", token: "parity-team" };
export const OTHER: Who = { path: "/mcp/agent", token: "parity-other" };
export const PLAYER: Who = { path: "/mcp/player", token: "parity-player" };
export const as = (who: Who, controller: string): Who => ({
  ...who,
  controller,
});

const ENV: Record<string, string> = {
  MCP_AGENT_MODE: "manual",
  MCP_AGENT_SPAWN: '{"x":1.50,"y":64,"z":-2}',
  MCP_AGENT_PROFILES:
    '{"builder":{"spawn":{"x":5,"y":70,"z":5},"gamemode":"creative"},"idle":{"mode":"off","spawn":{"x":0,"y":0,"z":0}}}',
  MCP_AGENT_CREDENTIALS:
    '{"team":{"token":"parity-team","max_agents":3,"spawn":{"x":9,"y":65,"z":9}},"other":{"token":"parity-other"}}',
  MCP_PLAYER_CREDENTIALS: '{"agent_fake1_a":{"token":"parity-player"}}',
};

export interface Side {
  name: "TypeScript" | "Blood";
  packPort: number;
  port: number;
  pack: AgentPack;
  /** The names of random IDs, in the order in which they came. */
  ids: Map<string, string>;
  start(): Promise<void>;
  /** Ends the bridge as a signal would. */
  stop(): Promise<void>;
}

export async function ready(port: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const up = await fetch(`http://127.0.0.1:${port}/api/status`).then(
      (r) => r.ok,
      () => false
    );
    if (up) return;
    await Bun.sleep(25);
  }
  throw new Error("a bridge did not start");
}

export interface PairSetup extends Setup {
  generation?: string;
  /** Settings that only the Blood bridge gets. */
  bloodEnv?: Record<string, string>;
  /** Makes the world of one side. */
  world?: (generation: string) => AgentWorld;
}
export interface Pair {
  ts: Side;
  blood: Side;
  setup: PairSetup;
  /** What the Blood bridge printed. */
  log: string[];
  stop(): Promise<void>;
}

export async function startPair(
  executable: string,
  setup: PairSetup = {}
): Promise<Pair> {
  const log: string[] = [];
  const env = { ...ENV, MCP_ALLOWED_HOSTS: "", ...setup.env };
  const side = (
    name: Side["name"],
    run: (ports: [number, number]) => Promise<() => Promise<void>>
  ): Side => {
    let end: (() => Promise<void>) | undefined;
    const made: Side = {
      name,
      packPort: 0,
      port: 0,
      pack: undefined as unknown as AgentPack,
      ids: new Map(),
      // Again on the same ports, if it ran before.
      start: async () => {
        end = await run([made.packPort, made.port]);
        await ready(made.packPort);
      },
      stop: async () => {
        await end?.();
      },
    };
    return made;
  };
  const ts = side("TypeScript", async ([packPort, port]) => {
    // The bridge in this process reads its settings when it is made.
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    const server = new MinecraftPackMCPServer();
    // As main() does it.
    const list = (name: string) =>
      process.env[name]
        ?.split(",")
        .map((part) => part.trim())
        .filter(Boolean);
    const hosts = list("MCP_ALLOWED_HOSTS");
    await server.start(
      packPort,
      port,
      ADMIN.token,
      undefined,
      hosts?.length ? hosts : undefined
    );
    return () => server.stopForTest();
  });
  const blood = side("Blood", async (ports) => {
    const { server, all } = await startNative(executable, ports, {
      ...process.env,
      ...env,
      ...setup.bloodEnv,
      MCP_BRIDGE_TOKEN: ADMIN.token,
    });
    void all.then((text) => log.push(text));
    return async () => {
      server.kill("SIGTERM");
      assert.equal(await server.exited, 0, "Blood did not shut down cleanly");
    };
  });
  for (const s of [ts, blood]) {
    await onFreePorts(2, async (ports) => {
      [s.packPort, s.port] = ports as [number, number];
      await s.start();
    });
    const generation = setup.generation ?? "parity-world";
    const world = setup.world?.(generation) ?? new AgentWorld(generation);
    // What a request finds then does not depend on time.
    world.promptJobs = true;
    const url = `http://127.0.0.1:${s.packPort}`;
    s.pack = new AgentPack(url, world, setup);
  }
  await Promise.all([ts.pack.settle(), blood.pack.settle()]);
  const stop = async () => {
    for (const s of [ts, blood]) {
      await s.stop();
      await s.pack.stop();
    }
  };
  return { ts, blood, setup, log, stop };
}

export const both = <T>(
  { ts, blood }: Pair,
  work: (side: Side) => Promise<T>
) => Promise.all([work(ts), work(blood)]);

// ── Requests ───────────────────────────────────────────────────────────────

export interface Answer {
  status: number;
  headers: Record<string, string | null>;
  body: JsonObject;
}

export async function ask(
  side: Side,
  who: Who,
  method: string,
  params: string,
  more: RequestInit & { extra?: Record<string, string> } = {}
): Promise<Answer> {
  const name = /^"(?:name|uri)":"([^"]*)",/.exec(params)?.[1];
  const response = await fetch(`http://127.0.0.1:${side.port}${who.path}`, {
    method: "POST",
    signal: AbortSignal.timeout(50_000),
    body: `{"jsonrpc":"2.0","id":1,"method":"${method}","params":{${params}"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"parity","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}`,
    ...more,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${who.token}`,
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
      ...(who.controller ? { "X-MCP-Controller-Id": who.controller } : {}),
      ...(who.profile ? { "X-MCP-Agent-Id": who.profile } : {}),
      ...more.extra,
    },
  });
  const text = await response.text();
  const line = text.trimStart().startsWith("{")
    ? text
    : (text
        .split(/\r?\n/)
        .find((l) => l.startsWith("data:") && l.length > 6)
        ?.slice(5) ?? "{}");
  const headers = Object.fromEntries(
    ["www-authenticate", "allow", "retry-after"].map((h) => [
      h,
      response.headers.get(h),
    ])
  );
  const body = JSON.parse(line) as JsonObject;
  // Each bridge has a name of its own.
  const meta = (body["result"] as JsonObject | undefined)?.["_meta"];
  if (meta) (body["result"] as JsonObject)["_meta"] = Object.keys(meta);
  return { status: response.status, headers, body };
}

export const UUID =
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;

/** Gives every random ID the name of its first appearance on that side. */
export function named<T>(side: Side, value: T): T {
  if (value === undefined) return value;
  const text = JSON.stringify(value).replace(UUID, (id) => {
    if (!side.ids.has(id)) side.ids.set(id, `ID${side.ids.size}`);
    return side.ids.get(id)!;
  });
  return JSON.parse(text) as T;
}
