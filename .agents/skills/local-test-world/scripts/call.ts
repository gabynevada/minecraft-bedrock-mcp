// Call one MCP tool on the local test stack; print its text, save its images.
//
//   bun call.ts <tool> ['<json args>'] [--label name] [--timeout secs] [--quiet]
//   bun call.ts --list
//
// Exit 0 = success, 1 = tool error or timeout, 2 = bridge unreachable.
// Images are written to $MC_SHOTS (default /tmp/mc-local)/<label>-<n>.png.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpTestClient } from "../../../../tests/helpers/mcp-client.ts";

const argv = process.argv.slice(2);
const positional: string[] = [];
let label: string | undefined;
let timeoutSecs = 120;
let quiet = false;
let list = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i] ?? "";
  if (a === "--label") label = argv[++i];
  else if (a === "--timeout") timeoutSecs = Number(argv[++i]);
  else if (a === "--quiet") quiet = true;
  else if (a === "--list") list = true;
  else positional.push(a);
}
const [tool, json = "{}"] = positional;
if (!list && !tool) {
  console.error("usage: bun call.ts <tool> ['<json args>'] | --list");
  process.exit(2);
}

const url = process.env["MCP_URL"] ?? "http://localhost:8060";
const token = process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token";
setTimeout(() => {
  console.error(`timed out after ${timeoutSecs}s`);
  process.exit(1);
}, timeoutSecs * 1000);

const client = new McpTestClient(url, token);
try {
  await client.connect();
} catch (err) {
  console.error(
    `Can't reach the MCP bridge at ${url} (bds.sh status): ${String(err)}`
  );
  process.exit(2);
}

if (list) {
  console.log((await client.listTools()).sort().join("\n"));
  await client.close();
  process.exit(0);
}

const out = await client.callTool(
  tool ?? "",
  JSON.parse(json) as Record<string, unknown>
);
if (!quiet) {
  console.log(out.text);
  const dir = process.env["MC_SHOTS"] ?? "/tmp/mc-local";
  if (out.images.length > 0) mkdirSync(dir, { recursive: true });
  out.images.forEach((img, i) => {
    const bytes = Buffer.from(img.data, "base64");
    const path = join(dir, `${label ?? tool}-${i + 1}.png`);
    writeFileSync(path, bytes);
    // PNG IHDR: width and height are big-endian u32s at bytes 16 and 20.
    const size = `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
    console.log(`[image ${i + 1}: ${path} (${size})]`);
  });
}
await client.close();
process.exit(out.isError ? 1 : 0);
