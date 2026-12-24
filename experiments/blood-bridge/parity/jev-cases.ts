/**
 * What the clients of the decision service are asked, and how the TypeScript one does it. The
 * service is `jev-service.ts` on this machine. Nothing here can reach the real one: the address that
 * the client asks for is replaced. It uses nothing of Bun, so that Node can run it too.
 */
import assert from "node:assert/strict";
import {
  type DecisionContext,
  JevDecisionProvider,
} from "../../../src/controller/jev.js";

export interface ClientCase {
  path: string;
  timeoutMs?: number;
  /** Milliseconds from the start of the case. */
  deadline?: number;
  /** Only the requests from this number on have the deadline. */
  hurried?: number;
  stopAfter?: number;
  /** The budget refuses the request. */
  refuse?: boolean;
  picture?: string;
  /** How many ask at once, each `apart` ms after the last, and whether for one character. */
  crowd?: number;
  apart?: number;
  same?: boolean;
  choose?: boolean;
}
/** What came of one request: the answer or a code, how often it was sent, and the milliseconds. */
export type Said = [unknown, number, number];

const statuses = [
  201, 204, 206, 300, 301, 302, 303, 304, 307, 308, 400, 401, 402, 403, 404,
  408, 418, 422, 429, 500, 502, 503, 504, 529, 599,
];
export const CASES: ClientCase[] = [
  { path: "/ok" },
  { path: "/ok", choose: true },
  { path: "/ok", picture: "iVBORw0KGgo=" },
  { path: "/chunked" },
  { path: "/drip" },
  { path: "/until-close" },
  { path: "/hints" },
  { path: "/bom" },
  { path: "/extra" },
  ...statuses.map((s) => ({ path: `/status/${s}` })),
  // The code counts at once, although the rest of the answer never comes.
  { path: "/status-then-silence/429", timeoutMs: 400 },
  { path: "/status-then-silence/200", timeoutMs: 200 },
  { path: "/silence", timeoutMs: 200 },
  { path: "/silence", timeoutMs: 1 },
  { path: "/silence", deadline: 150 },
  { path: "/silence", timeoutMs: 1000, stopAfter: 60 },
  { path: "/status-then-silence/200", timeoutMs: 1000, stopAfter: 60 },
  { path: "/late/150", timeoutMs: 400 },
  { path: "/endless", timeoutMs: 300 },
  { path: "/hang-up" },
  { path: "/reset" },
  { path: "/cut-short" },
  { path: "/cut-chunk" },
  { path: "/not-http" },
  { path: "/bad-length" },
  { path: "/not-json" },
  { path: "/empty" },
  { path: "/half-json" },
  { path: "/wrong-answers" },
  { path: "/wrong-types" },
  { path: "/big/1000000" },
  { path: "/big/7000000" },
  { path: "/big/9000000" },
  { path: "/ok", refuse: true },
  { path: "/ok", deadline: 1000 },
  { path: "/ok", deadline: 0 },
  { path: "/ok", deadline: -5 },
  { path: "/ok", stopAfter: 0 },
  // Four run at once, and one for each character. A newer question replaces a waiting one.
  { path: "/late/60", crowd: 9 },
  { path: "/late/120", crowd: 4, apart: 20, same: true },
  // Two wait longer for their turn than they may, and are never sent.
  {
    path: "/late/300",
    crowd: 6,
    apart: 40,
    timeoutMs: 1500,
    deadline: 60,
    hurried: 4,
  },
  { path: "/ok", crowd: 8 },
];

const STATE = { note: 'é "x"', n: 1.5 };
const OPTIONS = { left: "Go left", right: "Go right" };

/** Runs one case with the TypeScript client. `fetchIt` may add settings for certificates. */
export async function askTypeScript(
  base: string,
  key: string,
  cases: ClientCase[],
  fetchIt: typeof fetch = fetch
): Promise<Said[][]> {
  const out: Said[][] = [];
  let path = "";
  const providers = new Map<number, JevDecisionProvider>();
  const provider = (timeoutMs: number) => {
    let one = providers.get(timeoutMs);
    if (!one)
      providers.set(
        timeoutMs,
        (one = new JevDecisionProvider({
          apiKey: key,
          model: "jev-test",
          timeoutMs,
          fetch: ((url: string, init: RequestInit) => {
            assert.equal(url, "https://api.typesafe.ai/v1/systemone");
            return fetchIt(`${base}${path}`, init);
          }) as typeof fetch,
        }))
      );
    return one;
  };
  for (const c of cases) {
    path = c.path;
    const p = provider(c.timeoutMs ?? 1200);
    const one = async (n: number): Promise<Said> => {
      await new Promise((r) => setTimeout(r, (c.apart ?? 0) * n));
      const start = performance.now();
      const abort = new AbortController();
      if (c.stopAfter === 0) abort.abort();
      const timer =
        c.stopAfter === undefined
          ? undefined
          : setTimeout(() => abort.abort(), c.stopAfter);
      let sent = 0;
      const context: DecisionContext = {
        agentId: c.same ? "one" : `agent-${n}`,
        ...(c.deadline === undefined || n < (c.hurried ?? 0)
          ? {}
          : { deadline: Date.now() + c.deadline }),
        ...(c.picture ? { firstPersonPng: c.picture } : {}),
        onDispatch: () => {
          if (c.refuse) throw new Error("MODEL_CALL_LIMIT");
          sent++;
        },
      };
      const said = await (
        c.choose
          ? p.choose(STATE, OPTIONS, abort.signal, context)
          : p.evaluate(
              STATE,
              { action: { instructions: "Pick one", options: OPTIONS } },
              abort.signal,
              context
            )
      ).catch((e: unknown) => (e as Error).message);
      clearTimeout(timer);
      return [said, sent, performance.now() - start];
    };
    out.push(
      await Promise.all(Array.from({ length: c.crowd ?? 1 }, (_, n) => one(n)))
    );
  }
  return out;
}
