/**
 * Real camera command acceptance in the disposable local-test-world stack.
 * Requires MCP_AGENT_MODE=manual. Uses two owned simulated players, then removes
 * them. Command acceptance and exact-target receipts are observable; native
 * camera state/visual isolation are not. Unit tests cover stale timer ownership.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import type { ToolCallResult } from "../../src/types.js";
import { McpTestClient, type ToolCallOutcome } from "../helpers/mcp-client.js";

const url = process.env["MCP_URL"] ?? "http://localhost:8060";
const token = process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token";
const output =
  process.env["MC_CAMERA_OUTPUT"] ?? "/tmp/mc-tool-contract-camera";
const client = new McpTestClient(url, token);
const suffix = Date.now().toString(36);
const names = [`CameraA_${suffix}`, `CameraB_${suffix}`];
const area = `camera_contract_${suffix}`;
const created: string[] = [];
const evidence: Array<{
  tool: string;
  arguments: Record<string, unknown>;
  response: ToolCallOutcome["raw"];
}> = [];
const checks: Array<{
  name: string;
  status: "passed" | "failed" | "unsupported";
  detail?: string;
}> = [];
mkdirSync(output, { recursive: true });

async function call(tool: string, args: Record<string, unknown>) {
  const result = await client.callTool(tool, args);
  evidence.push({ tool, arguments: args, response: result.raw });
  return result;
}
function receipt(result: ToolCallOutcome) {
  return result.raw.result?.["structuredContent"] as ToolCallResult | undefined;
}
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    checks.push({ name, status: "passed" });
    console.log(`PASS ${name}`);
  } catch (error) {
    checks.push({ name, status: "failed", detail: String(error) });
    console.error(`FAIL ${name}: ${String(error)}`);
  }
}

let connected = false;
try {
  await client.connect();
  connected = true;
  await check(
    "camera rejects implicit broadcast before native execution",
    async () => {
      const result = await call("camera", { action: "reset" });
      assert(result.isError, "Missing explicit targets must be rejected");
    }
  );
  const loaded = await call("execute_command", {
    command: `tickingarea add 20 -64 16 31 -40 26 ${area} true`,
  });
  assert(!loaded.isError, loaded.text);
  for (const [index, name] of names.entries()) {
    const result = await call("agent", {
      action: "create",
      name,
      spawn: { x: 24, y: -60, z: 20 + index * 3 },
    });
    assert(
      !result.isError,
      `Managed-player setup requires manual mode: ${result.text}`
    );
    const data = receipt(result)?.data as { player_name?: string } | undefined;
    assert.equal(data?.player_name, name);
    created.push(name);
  }
  const probe = await call("camera", {
    action: "reset",
    player_name: names[0],
  });
  const unsupported =
    probe.isError &&
    /simulated.*(?:unsupported|not supported|cannot)|(?:unsupported|not supported).*camera|camera.*(?:unsupported|not supported)|only.*(?:real|network).*player/i.test(
      probe.text
    );
  if (unsupported) {
    checks.push({
      name: "native camera on simulated players",
      status: "unsupported",
      detail: probe.text,
    });
    console.warn(`UNSUPPORTED native simulated-player cameras: ${probe.text}`);
  } else {
    assert(!probe.isError, `Native camera reset rejected: ${probe.text}`);
    for (const [index, name] of names.entries()) {
      await check(
        `native move_to accepts only exact target ${name}`,
        async () => {
          const result = await call("camera", {
            action: "move_to",
            player_name: name,
            x: 24,
            y: -57,
            z: 20 + index * 3,
            pitch: 10,
            yaw: 45,
          });
          assert(!result.isError, result.text);
          assert.deepEqual(
            (receipt(result)?.data as { targets?: string[] })?.targets,
            [name]
          );
        }
      );
    }
    await check("native fade accepts an explicit one-player list", async () => {
      const result = await call("camera", {
        action: "fade",
        players: [names[0]],
        fade_in: 0,
        fade_hold: 0,
        fade_out: 0,
        color: "black",
      });
      assert(!result.isError, result.text);
      assert.deepEqual(
        (receipt(result)?.data as { targets?: string[] })?.targets,
        [names[0]]
      );
    });
    for (const name of names) {
      await check(
        `native reset accepts only exact target ${name}`,
        async () => {
          const result = await call("camera", {
            action: "reset",
            player_name: name,
          });
          assert(!result.isError, result.text);
          assert.deepEqual(
            (receipt(result)?.data as { targets?: string[] })?.targets,
            [name]
          );
        }
      );
    }
  }
} catch (error) {
  checks.push({
    name: "setup or native capability probe",
    status: "failed",
    detail: String(error),
  });
  console.error(String(error));
} finally {
  if (connected) {
    for (const name of created) {
      try {
        await call("camera", { action: "reset", player_name: name });
        const removed = await call("agent", { action: "remove", agent: name });
        assert(!removed.isError, removed.text);
      } catch (error) {
        checks.push({
          name: `cleanup ${name}`,
          status: "failed",
          detail: String(error),
        });
      }
    }
    await call("execute_command", {
      command: `tickingarea remove ${area}`,
    }).catch(() => undefined);
    await client.close();
  }
  writeFileSync(
    `${output}/camera-contract.json`,
    JSON.stringify(
      {
        url,
        checks,
        evidence,
        limitations:
          "Native command acceptance and target receipts only. No visual camera state readback; per-player timer isolation is unit-tested.",
      },
      null,
      2
    )
  );
}
console.log(
  `Camera contract: ${checks.filter((check) => check.status === "passed").length} passed, ${checks.filter((check) => check.status === "failed").length} failed, ${checks.filter((check) => check.status === "unsupported").length} unsupported. Evidence: ${output}/camera-contract.json`
);
process.exitCode = checks.some((check) => check.status === "failed")
  ? 1
  : checks.some((check) => check.status === "unsupported")
    ? 2
    : 0;
