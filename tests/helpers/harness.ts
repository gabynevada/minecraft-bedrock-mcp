/**
 * Full-stack integration harness.
 *
 * Boots the *real* MinecraftPackMCPServer in-process on ephemeral ports,
 * attaches a FakePack (driving a FakeWorld) over the real PackBridge wire,
 * and hands back a connected McpTestClient. Nothing is mocked between the
 * MCP client and the wire: MCP client → McpHttpServer → tool →
 * PackWorldAdapter → PackBridge → FakePack → FakeWorld.
 *
 * Importing src/server-pack.ts is side-effect free thanks to the
 * `if (import.meta.main)` guard added in the testability refactor.
 */

import { createServer } from "node:net";

import { MinecraftPackMCPServer } from "../../src/server-pack.js";
import { FakeWorld, type FakeWorldOptions } from "./fake-world.js";
import { FakePack } from "./fake-pack.js";
import { McpTestClient } from "./mcp-client.js";

const TEST_TOKEN = "integration-test-token";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const { port } = addr;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("could not determine free port")));
      }
    });
  });
}

async function waitForBridge(baseUrl: string, maxMs = 5000): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/status`);
      if (res.status === 200) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`PackBridge did not come up at ${baseUrl}`);
}

export interface Harness {
  server: MinecraftPackMCPServer;
  pack: FakePack;
  client: McpTestClient;
  world: FakeWorld;
  packPort: number;
  mcpPort: number;
  stop: () => Promise<void>;
}

export interface StartHarnessOptions {
  world?: FakeWorldOptions;
  pollIntervalMs?: number;
}

/** Boot the whole stack and return a ready-to-drive harness. */
export async function startHarness(
  opts: StartHarnessOptions = {}
): Promise<Harness> {
  const packPort = await freePort();
  // freePort() releases its probe socket, so the OS may hand back the same
  // port twice; both listeners would then collide with EADDRINUSE.
  let mcpPort = await freePort();
  while (mcpPort === packPort) mcpPort = await freePort();

  // server-pack reads MCP_BRIDGE_TOKEN from the env at start().
  process.env["MCP_BRIDGE_TOKEN"] = TEST_TOKEN;

  const server = new MinecraftPackMCPServer();
  await server.start(packPort, mcpPort, TEST_TOKEN);

  const packBase = `http://127.0.0.1:${packPort}`;
  await waitForBridge(packBase);

  const world = new FakeWorld(opts.world);
  const pack = new FakePack({
    baseUrl: packBase,
    world,
    ...(opts.pollIntervalMs !== undefined
      ? { pollIntervalMs: opts.pollIntervalMs }
      : {}),
  });
  await pack.start();

  const client = new McpTestClient(`http://127.0.0.1:${mcpPort}`, TEST_TOKEN);
  await client.initialize();

  const stop = async (): Promise<void> => {
    await client.close();
    await pack.stop();
    // server.shutdown() calls process.exit(0); tear down the listeners
    // directly instead so the test runner survives.
    await server.stopForTest();
  };

  return {
    server,
    pack,
    client,
    world,
    packPort,
    mcpPort,
    stop,
  };
}
