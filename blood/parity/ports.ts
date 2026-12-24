/**
 * Starting bridges on free ports, for all scripts here. Another process can take a port between the
 * moment when it was found free and the moment when a bridge listens. Only then is a start tried
 * again, on other ports. Every other failure counts.
 */
import "./steady.js";
import assert from "node:assert/strict";
import { createServer } from "node:net";

/** Ports that are free now, and differ. */
export async function freePorts(count: number): Promise<number[]> {
  // Hold all probes open together so the ports differ.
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

export const isTaken = (error: unknown): boolean =>
  (error as { code?: unknown } | undefined)?.code === "EADDRINUSE";

/** The error of a bridge that ended because a port was taken, by what it printed. */
export const asTaken = (said: string): Error | undefined =>
  /Address already in use|EADDRINUSE/.test(said)
    ? Object.assign(new Error(said), { code: "EADDRINUSE" })
    : undefined;

/**
 * Runs `start` with free ports, and again with others when one of them was taken meanwhile. A server
 * of node:http reports that outside of any promise, so this listens for it, too.
 */
export async function onFreePorts<T>(
  count: number,
  start: (ports: number[]) => Promise<T>
): Promise<T> {
  for (let tries = 1; ; tries++) {
    const ports = await freePorts(count);
    let report: (error: unknown) => void = () => {};
    const reported = new Promise<never>((_, fail) => (report = fail));
    const listener = (error: unknown) => {
      if (isTaken(error)) return report(error);
      process.stderr.write(`${(error as Error)?.stack ?? String(error)}\n`);
      process.exit(1);
    };
    process.on("uncaughtException", listener);
    try {
      return await Promise.race([start(ports), reported]);
    } catch (error) {
      if (!isTaken(error) || tries === 5) throw error;
    } finally {
      process.off("uncaughtException", listener);
    }
  }
}

/** Every bridge that this process started. None may outlive it, whatever goes wrong. */
export const servers = new Set<Bun.Subprocess>();
process.on("exit", () => {
  for (const server of servers) server.kill("SIGKILL");
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => process.exit(1));

export interface Native {
  server: Bun.Subprocess<"ignore", "ignore", "pipe">;
  /** What it has printed. */
  said: () => string;
  /** Resolves with everything that it printed, once it has ended. */
  all: Promise<string>;
}

/** Starts an executable bridge on the given ports and waits until it listens on both. */
export async function startNative(
  executable: string,
  [packPort, mcpPort]: readonly number[],
  env: Record<string, string | undefined>
): Promise<Native> {
  const server = Bun.spawn(
    [executable, `--port=${packPort}`, `--mcp-port=${mcpPort}`],
    { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" }
  );
  servers.add(server);
  void server.exited.then(() => servers.delete(server));
  let said = "";
  const all = (async () => {
    const decoder = new TextDecoder();
    for await (const part of server.stderr)
      said += decoder.decode(part, { stream: true });
    return said;
  })();
  for (let i = 0; i < 400; i++) {
    if (/pack API on|MCP \S+ listening on port/.test(said))
      return { server, said: () => said, all };
    if (server.exitCode !== null) {
      await all;
      throw asTaken(said) ?? new Error(`${executable} did not start: ${said}`);
    }
    await Bun.sleep(10);
  }
  server.kill("SIGKILL");
  throw new Error(`${executable} did not start in time: ${said}`);
}
