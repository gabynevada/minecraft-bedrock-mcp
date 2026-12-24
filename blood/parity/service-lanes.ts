/**
 * The TypeScript bridge and the Blood bridge side by side, each with a fake decision service of its own,
 * for embodied-service.ts and stopping.ts. Whoever imports this can no longer reach the real service.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  ask,
  type Pair,
  type PairSetup,
  type Side,
  startPair,
  type Who,
} from "./agent-bridges.js";
import { keptResult } from "./delivery.js";
import { FakeJev } from "./jev-service.js";
import type { JsonObject } from "./two-bridges.js";

/** Keys, tokens and what the service says in its failures. No answer may hold them. */
export const SECRETS = /parity-key|parity-admin|parity-team|SECRET-IN-BODY/;

/** For each key, where its questions go. */
const services = new Map<string, FakeJev>();
const plainFetch = globalThis.fetch;
/**
 * The ports of bridges that started again. TypeScript does so in this process, where the old bridge
 * still answers on connections that were kept. The end of a real process ends them.
 */
export const restarted = new Set<string>();
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (!url.startsWith("https://api.typesafe.ai/"))
      return plainFetch(
        input as string,
        restarted.has(new URL(url).port) ? { ...init, keepalive: false } : init
      );
    const key = new Headers(init?.headers).get("authorization")!.slice(7);
    const { port } = services.get(key)!;
    return plainFetch(`http://127.0.0.1:${port}/v1/systemone`, init);
  },
  plainFetch
);

// ── Calls ──────────────────────────────────────────────────────────────────

async function readKept(side: Side, who: Who, index: string) {
  const read = async (uri: string) => {
    const { body } = await ask(side, who, "resources/read", `"uri":"${uri}",`);
    const { contents } = body["result"] as unknown as {
      contents: Array<{ text: string }>;
    };
    return contents[0]!.text;
  };
  let text = "";
  const { first } = JSON.parse(await read(index)) as { first: string };
  for (let next: string | null = first; next;) {
    const page = JSON.parse(await read(next)) as {
      chunk: string;
      next: string | null;
    };
    text += page.chunk;
    next = page.next;
  }
  return JSON.parse(text) as JsonObject;
}

/** Calls a tool and returns its whole result object, or what refused it. */
export async function call(
  side: Side,
  who: Who,
  name: string,
  args: JsonObject,
  signal?: AbortSignal
): Promise<JsonObject> {
  const { status, body } = await ask(
    side,
    who,
    "tools/call",
    `"name":"${name}","arguments":${JSON.stringify(args)},`,
    signal ? { signal } : {}
  );
  const result = body["result"] as unknown as
    | { structuredContent?: JsonObject; content: Array<{ text: string }> }
    | undefined;
  if (!result) return { refused: status, body };
  if (!result.structuredContent) {
    // The wording differs. Both must refuse the same arguments, and send nothing.
    const start = `Input validation error: Invalid arguments for tool ${name}: `;
    assert(result.content[0]!.text.startsWith(start), result.content[0]!.text);
    return { invalid: true };
  }
  const envelope = result.structuredContent;
  assert.equal(result.content[0]!.text, JSON.stringify(envelope));
  const kept = keptResult(envelope);
  return kept ? readKept(side, who, kept.uri) : envelope;
}

// ── Lanes ──────────────────────────────────────────────────────────────────

export interface Lane {
  pair: Pair;
  jevs: [FakeJev, FakeJev];
  dirs: [string, string];
}
export const sideOf = (lane: Lane, side: Side): 0 | 1 =>
  side === lane.pair.ts ? 0 : 1;

let lanesMade = 0;

export interface LaneSettings {
  /** A directory for what the bridges write. */
  temp: string;
  world: NonNullable<PairSetup["world"]>;
  hasKey?: boolean;
  env?: Record<string, string>;
  bloodEnv?: Record<string, string>;
}
/** Starts both bridges with a fake service and a directory for memories each. */
export async function openLane(
  executable: string,
  { temp, world, hasKey = true, env, bloodEnv }: LaneSettings
): Promise<Lane> {
  const jevs: Lane["jevs"] = [await FakeJev.start(), await FakeJev.start()];
  const n = lanesMade++;
  const key = `parity-key-${n}`;
  services.set(`${key}-ts`, jevs[0]);
  services.set(`${key}-blood`, jevs[1]);
  // One directory above does not exist yet either.
  const dirs: Lane["dirs"] = [
    join(temp, `ts${n}`, "players"),
    join(temp, `blood${n}`, "players"),
  ];
  const pair = await startPair(executable, {
    env: {
      TYPESAFE_API_KEY: hasKey ? `${key}-ts` : "",
      TYPESAFE_MODEL: "",
      JEV_MEMORY_DIR: dirs[0],
      ...env,
    },
    bloodEnv: {
      TYPESAFE_API_KEY: hasKey ? `${key}-blood` : "",
      JEV_MEMORY_DIR: dirs[1],
      PARITY_JEV_URL: `http://127.0.0.1:${jevs[1].port}/v1/systemone`,
      ...bloodEnv,
    },
    world,
  });
  return { pair, jevs, dirs };
}

export async function closeLane({ pair, jevs }: Lane): Promise<void> {
  await pair.stop();
  assert.doesNotMatch(pair.log.join(""), SECRETS, "Blood prints a secret");
  for (const jev of jevs) jev.stop();
}
