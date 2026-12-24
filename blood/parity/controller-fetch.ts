/**
 * Loaded before src/controller/cli.ts by controller.ts. It sends questions for the decision service to
 * the fake one that PARITY_JEV_URL names, and lets nothing else leave this machine.
 */
import "./steady.js";
const plain = globalThis.fetch;
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "api.typesafe.ai")
      return plain(
        process.env["PARITY_JEV_URL"] ?? "http://127.0.0.1:9/",
        init
      );
    if (!["127.0.0.1", "localhost"].includes(url.hostname))
      throw new Error("only this machine is allowed");
    return plain(input as string, init);
  },
  plain
);
