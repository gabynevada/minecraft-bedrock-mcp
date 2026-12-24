#!/usr/bin/env bun
/**
 * The TypeScript bridge with the fake decision service of goals-real.ts, for real.sh. Every request to
 * another host is refused, so that nothing here can reach the real service.
 */
const service = process.env["PARITY_JEV_URL"];
if (!service?.startsWith("http://127.0.0.1:"))
  throw new Error("PARITY_JEV_URL must name a service on this machine");
const plain = globalThis.fetch;
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "api.typesafe.ai") return plain(service, init);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
      throw new Error(`refused ${url.hostname}`);
    return plain(input, init);
  },
  plain
);
await import("../../../src/cli.js");
