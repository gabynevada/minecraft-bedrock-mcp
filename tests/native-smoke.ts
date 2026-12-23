/** Drive the compiled executable from an empty directory, so nothing can be
 * loaded from the checkout. Run `bun run build` first, then this file. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROJECT_VERSION } from "../src/version.js";
import { FakePack } from "./helpers/fake-pack.js";
import { FakeWorld } from "./helpers/fake-world.js";
import { McpTestClient } from "./helpers/mcp-client.js";

const executable = resolve(process.argv[2] ?? "dist/bedrock-mcp");
const token = "native-smoke-token";
const cwd = await mkdtemp(join(tmpdir(), "bedrock-mcp-native-"));

async function freePorts(): Promise<[number, number]> {
  // Hold both probes open together so the ports differ.
  const probes = [createServer(), createServer()];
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
  return [ports[0]!, ports[1]!];
}

const [packPort, mcpPort] = await freePorts();
const env = {
  ...process.env,
  MCP_BRIDGE_TOKEN: token,
  MCP_URL: `http://127.0.0.1:${mcpPort}/mcp`,
};
const server = Bun.spawn(
  [executable, `--port=${packPort}`, `--mcp-port=${mcpPort}`],
  { cwd, env, stdout: "ignore", stderr: "pipe" }
);
const stderr = new Response(server.stderr).text();
let passed = false;
try {
  const baseUrl = `http://127.0.0.1:${packPort}`;
  for (let i = 0; ; i++) {
    const ready = await fetch(`${baseUrl}/api/status`).then(
      (r) => r.ok,
      () => false
    );
    if (ready) break;
    assert(i < 400 && server.exitCode === null, "The bridge did not start");
    await Bun.sleep(25);
  }
  const world = new FakeWorld();
  for (let x = 0; x < 32; x++)
    for (let z = 0; z < 32; z++)
      world.setBlockDirect(x, 64, z, "minecraft:stone");
  const pack = new FakePack({ baseUrl, world });
  await pack.start();
  const client = new McpTestClient(`http://127.0.0.1:${mcpPort}`, token);
  await client.connect();
  assert((await client.listToolDefinitions()).length > 10);

  // 32×16×32 cells in two isometric views is large enough for a render worker.
  const scan = await client.callTool("scan", {
    action: "inspect",
    bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 31, y: 75, z: 31 } },
    render: { views: ["iso_ne", "iso_sw"] },
  });
  assert(!scan.isError, scan.text);
  assert.deepEqual(
    scan.images.map((image) => image.mimeType),
    ["image/png", "image/png"]
  );

  const call = Bun.spawn([executable, "call"], { cwd, env, stderr: "pipe" });
  const [listed, callError] = await Promise.all([
    new Response(call.stdout).text(),
    new Response(call.stderr).text(),
  ]);
  assert.equal(await call.exited, 0, callError);
  assert((JSON.parse(listed) as { tools: unknown[] }).tools.length > 10);

  await client.close();
  await pack.stop();
  server.kill("SIGTERM");
  assert.equal(await server.exited, 0, "The bridge did not shut down cleanly");
  passed = true;
  console.log(`Native bridge ${PROJECT_VERSION} passed: ${executable}`);
} finally {
  if (server.exitCode === null) server.kill("SIGKILL");
  if (!passed) console.error(await stderr);
  await rm(cwd, { recursive: true, force: true });
}
