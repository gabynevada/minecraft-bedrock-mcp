#!/usr/bin/env bun
/**
 * Pack-side E2E test — runs in a separate container from the bridge.
 *
 * Simulates exactly what behavior-pack/scripts/main.js does:
 *   POST /api/hello  →  GET /api/poll (loop)  →  POST /api/results  →  POST /api/event
 *
 * Connects to a live PackBridge server over Docker networking and asserts
 * that every step of the wire protocol works correctly.
 *
 * Exit 0 = all assertions passed.  Exit 1 = at least one failure.
 */

const BRIDGE = process.env.BRIDGE_URL ?? "http://bridge:8059";
const WAIT_MS = 30_000;

// ─── Assertion helpers ────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function pass(label: string): void {
  console.log(`  ✓  ${label}`);
  passed++;
}

function fail(label: string, detail?: unknown): void {
  const extra = detail !== undefined ? `  →  ${JSON.stringify(detail)}` : "";
  console.error(`  ✗  ${label}${extra}`);
  failed++;
}

function assert(cond: boolean, label: string, detail?: unknown): void {
  if (cond) {
    pass(label);
  } else {
    fail(label, detail);
  }
}

// ─── HTTP helpers (mirror main.js) ───────────────────────────────────────────

async function getJson(path: string): Promise<unknown> {
  const res = await fetch(`${BRIDGE}${path}`);
  return res.json();
}

async function postJson(
  path: string,
  body: unknown
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${BRIDGE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function waitForBridge(): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  process.stdout.write("  Waiting for bridge");
  while (Date.now() < deadline) {
    try {
      await fetch(`${BRIDGE}/api/status`);
      process.stdout.write(" ready\n");
      return;
    } catch {
      process.stdout.write(".");
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error(`Bridge not reachable at ${BRIDGE} after ${WAIT_MS}ms`);
}

// ─── Fake player (matches pack-bridge.test.ts for consistency) ───────────────

const LOCAL_PLAYER = {
  name: "Gaby",
  xuid: "xuid-gaby",
  isLocalPlayer: true,
  isValid: true,
  isLoaded: true,
  rawName: "Gaby",
  uniqueId: "uid-gaby",
  uuid: "uuid-gaby",
  deviceId: "dev-gaby",
};

// ─── Pack-side poll loop ──────────────────────────────────────────────────────
// Simulates the 3-tick poll interval from main.js.  Runs for a fixed number
// of ticks, resolving any tasks it receives with fake-but-realistic data.

type Task = {
  type: string;
  id: string;
  cmd?: string;
  op?: string;
  playerName?: string;
  query?: string;
  x?: number;
  z?: number;
};
type TaskResult = {
  id: string;
  statusCode: number;
  statusMessage: string;
  data?: unknown;
};

async function runPollLoop(ticks: number): Promise<Task[]> {
  const seen: Task[] = [];
  for (let i = 0; i < ticks; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const poll = (await getJson("/api/poll")) as { tasks: Task[] };
    if (poll.tasks.length === 0) continue;

    const results: TaskResult[] = poll.tasks.map((task) => {
      seen.push(task);
      if (task.type === "cmd") {
        return { id: task.id, statusCode: 0, statusMessage: "ok" };
      }
      if (task.type === "playerOp" && task.op === "getLocation") {
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: { x: 10, y: 64, z: -5 },
        };
      }
      if (task.type === "playerOp" && task.op === "query") {
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: { yRot: 90, xRot: 0 },
        };
      }
      if (task.type === "playerOp" && task.op === "getInventory") {
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: [{ slot: 0, typeId: "minecraft:diamond_sword", amount: 1 }],
        };
      }
      if (task.type === "dimQuery") {
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: {
            blockName: "minecraft:grass_block",
            location: { x: task.x ?? 0, y: 64, z: task.z ?? 0 },
          },
        };
      }
      return {
        id: task.id,
        statusCode: -1,
        statusMessage: "Unknown task type",
      };
    });

    await postJson("/api/results", results);
  }
  return seen;
}

// ─── Main test ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`\n══ Pack-side E2E test  (bridge: ${BRIDGE}) ══\n`);

  await waitForBridge();

  // ── 1. Status before hello ────────────────────────────────────────────────
  console.log("\n[1] Pre-hello state");
  const s0 = (await getJson("/api/status")) as Record<string, unknown>;
  assert(s0["connected"] === false, "not connected before hello", s0);

  const p0 = (await getJson("/api/poll")) as Record<string, unknown>;
  assert(
    Array.isArray(p0["tasks"]) && (p0["tasks"] as unknown[]).length === 0,
    "poll empty before hello"
  );

  // ── 2. POST /api/hello ────────────────────────────────────────────────────
  console.log("\n[2] Hello (pack registers with bridge)");
  const hello = await postJson("/api/hello", {
    packVersion: "1.0.0",
    worldName: "Docker Test World",
    localPlayer: LOCAL_PLAYER,
    players: [LOCAL_PLAYER],
  });
  assert(hello.status === 200, "hello returns 200", hello.status);

  const s1 = (await getJson("/api/status")) as Record<string, unknown>;
  assert(s1["connected"] === true, "connected after hello", s1);
  assert(
    s1["worldName"] === "Docker Test World",
    "worldName matches",
    s1["worldName"]
  );
  assert(
    s1["playerCount"] === 1,
    "playerCount = 1 after hello",
    s1["playerCount"]
  );

  // ── 3. Drain greeting task then assert poll empty ─────────────────────────
  // server-pack.ts queues a `say` command on connect ("AI tools are now available").
  // Drain it the same way the real pack would — poll + post results.
  console.log("\n[3] Poll (drain connect greeting, then assert empty)");
  await runPollLoop(5); // ~750ms — enough to drain the greeting say command
  const p1 = (await getJson("/api/poll")) as Record<string, unknown>;
  assert(
    Array.isArray(p1["tasks"]) && (p1["tasks"] as unknown[]).length === 0,
    "poll empty after draining connect greeting"
  );
  assert(p1["connected"] === true, "poll body includes connected=true");

  // ── 4. Player events ──────────────────────────────────────────────────────
  console.log("\n[4] Player events");
  await postJson("/api/event", { type: "playerJoin", playerName: "Kai" });
  await runPollLoop(5); // drain playerJoin welcome message
  const s2 = (await getJson("/api/status")) as Record<string, unknown>;
  assert(
    s2["playerCount"] === 2,
    "playerCount = 2 after playerJoin",
    s2["playerCount"]
  );

  await postJson("/api/event", { type: "playerLeave", playerName: "Kai" });
  const s3 = (await getJson("/api/status")) as Record<string, unknown>;
  assert(
    s3["playerCount"] === 1,
    "playerCount = 1 after playerLeave",
    s3["playerCount"]
  );

  // ── 5. Poll loop — verify stable after draining ───────────────────────────
  // All greeting tasks have been drained above.  An extra 10-tick pass should
  // see nothing new.  Command round-trips are covered by pack-bridge.test.ts.
  console.log("\n[5] Poll loop (10 ticks × 150ms — should be idle)");
  const seen = await runPollLoop(10);
  assert(
    seen.length === 0,
    `poll loop idle — no unexpected tasks (saw ${seen.length})`
  );

  // ── 6. Disconnect ─────────────────────────────────────────────────────────
  console.log("\n[6] Disconnect");
  const disc = await postJson("/api/disconnect", {});
  assert(disc.status === 200, "disconnect returns 200", disc.status);
  const s4 = (await getJson("/api/status")) as Record<string, unknown>;
  assert(s4["connected"] === false, "not connected after disconnect", s4);

  // ── 7. Re-connect ─────────────────────────────────────────────────────────
  console.log("\n[7] Re-connect after disconnect");
  const hello2 = await postJson("/api/hello", {
    packVersion: "1.0.0",
    worldName: "Docker Test World",
    localPlayer: LOCAL_PLAYER,
    players: [LOCAL_PLAYER],
  });
  assert(hello2.status === 200, "re-hello returns 200");
  const s5 = (await getJson("/api/status")) as Record<string, unknown>;
  assert(s5["connected"] === true, "connected after re-hello");

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log(
    `\n══ ${passed + failed} assertions: ${passed} passed, ${failed} failed ══\n`
  );

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
