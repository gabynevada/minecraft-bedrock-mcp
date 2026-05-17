/**
 * Minecraft MCP Bridge — Behavior Pack Entry Point
 *
 * This script runs inside Bedrock Dedicated Server (BDS) as a behavior pack.
 * On world load it registers with the MCP bridge server via HTTP, then polls
 * every 3 ticks (~150 ms) for pending tasks (commands + rich operations),
 * executes them using @minecraft/server scripting APIs, and posts results back.
 * Events (player join/leave) are pushed immediately.
 *
 * Requires:
 *   - @minecraft/server / @minecraft/server-net at manifest version "beta"
 *     (numbered API versions are dropped by recent BDS; "beta" is stable here)
 *   - "Beta APIs" experiment enabled on the world
 *   - @minecraft/server-net allowed via permissions.json (incl. host "bridge:8059")
 *   - Bridge reachable at http://bridge:8059 (container on the BDS Docker
 *     network with network-alias "bridge"; see .mcp.json)
 *
 * Wire protocol mirrors src/transport/pack-bridge.ts TaskResult/Task types.
 */

import { world, system, Player } from "@minecraft/server";
import {
  http,
  HttpRequest,
  HttpRequestMethod,
  HttpHeader,
} from "@minecraft/server-net";

// ─── Configuration ────────────────────────────────────────────────────────────

// The bridge runs as a container on the same Docker network as BDS, joined
// with network-alias "bridge" (see .mcp.json). Docker's embedded DNS resolves
// it regardless of host OS — one canonical address, correct by construction.
const BRIDGE_URL = "http://bridge:8059";
const PACK_VERSION = "1.0.0";
const POLL_INTERVAL_TICKS = 3; // ~150 ms

// ─── Wire-protocol types (must match src/transport/pack-bridge.ts) ────────────

interface TaskCmd {
  type: "cmd";
  id: string;
  cmd: string;
}

interface TaskPlayerOp {
  type: "playerOp";
  id: string;
  op:
    | "getLocation"
    | "query"
    | "getTags"
    | "getPing"
    | "getAbilities"
    | "getInventory";
  playerName: string;
}

interface TaskDimQuery {
  type: "dimQuery";
  id: string;
  query: "getTopSolidBlock";
  x: number;
  z: number;
  yMax?: number;
}

interface TaskWorldOp {
  type: "worldOp";
  id: string;
  op: "getTime";
}

type Task = TaskCmd | TaskPlayerOp | TaskDimQuery | TaskWorldOp;

interface TaskResult {
  id: string;
  statusCode: number;
  statusMessage: string;
  data?: unknown;
}

interface PollResponse {
  tasks: Task[];
  connected: boolean;
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

async function post(path: string, body: unknown): Promise<void> {
  const req = new HttpRequest(`${BRIDGE_URL}${path}`);
  req.method = HttpRequestMethod.Post;
  req.body = JSON.stringify(body);
  req.headers = [new HttpHeader("Content-Type", "application/json")];
  await http.request(req);
}

/**
 * Polls the bridge. Returns the parsed response (including the bridge's view
 * of whether *this* pack is registered), or null on any network/HTTP error
 * (bridge gone — e.g. the MCP session ended and its container was removed).
 */
async function poll(): Promise<PollResponse | null> {
  try {
    const req = new HttpRequest(`${BRIDGE_URL}/api/poll`);
    req.method = HttpRequestMethod.Get;
    const res = await http.request(req);
    if (res.status !== 200) return null;
    const body = JSON.parse(res.body) as PollResponse;
    return { tasks: body.tasks ?? [], connected: body.connected !== false };
  } catch {
    return null;
  }
}

// ─── Task handlers ────────────────────────────────────────────────────────────

// Lazily resolved: world.getDimension() is a native call that cannot run
// during early (module-evaluation) execution on modern @minecraft/server.
let _overworld: ReturnType<typeof world.getDimension> | undefined;
function getOverworld(): ReturnType<typeof world.getDimension> {
  return (_overworld ??= world.getDimension("overworld"));
}

function handleCmd(task: TaskCmd): TaskResult {
  try {
    const result = getOverworld().runCommand(task.cmd);
    return {
      id: task.id,
      statusCode: result.successCount > 0 ? 0 : -1,
      statusMessage: "",
    };
  } catch (e) {
    return {
      id: task.id,
      statusCode: -1,
      statusMessage: String(e),
    };
  }
}

function findPlayer(name: string): Player | undefined {
  return world.getPlayers().find((p) => p.name === name);
}

async function handlePlayerOp(task: TaskPlayerOp): Promise<TaskResult> {
  const player = findPlayer(task.playerName);
  if (!player) {
    return {
      id: task.id,
      statusCode: -1,
      statusMessage: `Player ${task.playerName} not found`,
    };
  }

  try {
    switch (task.op) {
      case "getLocation": {
        const loc = player.location;
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: { x: loc.x, y: loc.y, z: loc.z },
        };
      }

      case "query": {
        const rot = player.getRotation();
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          // yRot matches socket-be convention (Minecraft yaw)
          data: { yRot: rot.y, xRot: rot.x },
        };
      }

      case "getTags": {
        const tags = player.getTags();
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: tags,
        };
      }

      case "getPing": {
        // @minecraft/server 1.14 exposes player.clientSystemInfo.maxRenderDistance
        // but not ping directly. Return 0 as a safe default.
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: 0,
        };
      }

      case "getAbilities": {
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: { mayfly: false, worldbuilder: false, mute: false },
        };
      }

      case "getInventory": {
        // EntityInventoryComponent is available in @minecraft/server stable
        const inv = player.getComponent("inventory") as
          | {
              container?: {
                size: number;
                getItem(
                  slot: number
                ):
                  | { typeId: string; amount: number; nameTag?: string }
                  | undefined;
              };
            }
          | undefined;
        const items: Array<{
          slot: number;
          typeId: string;
          amount: number;
          nameTag?: string;
        }> = [];
        if (inv?.container) {
          for (let i = 0; i < inv.container.size; i++) {
            const item = inv.container.getItem(i);
            if (item) {
              items.push({
                slot: i,
                typeId: item.typeId,
                amount: item.amount,
                ...(item.nameTag ? { nameTag: item.nameTag } : {}),
              });
            }
          }
        }
        return { id: task.id, statusCode: 0, statusMessage: "", data: items };
      }
    }
  } catch (e) {
    return { id: task.id, statusCode: -1, statusMessage: String(e) };
  }
}

function handleDimQuery(task: TaskDimQuery): TaskResult {
  if (task.query === "getTopSolidBlock") {
    try {
      const yMax = task.yMax ?? 320;
      // getTopmostBlock returns the highest non-air block at (x, z) below yMax.
      const block = getOverworld().getTopmostBlock(
        { x: task.x, z: task.z },
        yMax
      );
      if (block) {
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: {
            blockName: block.typeId,
            location: {
              x: block.location.x,
              y: block.location.y,
              z: block.location.z,
            },
          },
        };
      }
    } catch {
      // getTopmostBlock may not be available in all Bedrock versions; fall through.
    }
    return {
      id: task.id,
      statusCode: 0,
      statusMessage: "",
      data: {
        blockName: "minecraft:air",
        location: { x: task.x, y: 0, z: task.z },
      },
    };
  }
  return { id: task.id, statusCode: -1, statusMessage: "Unknown dimQuery" };
}

function handleWorldOp(task: TaskWorldOp): TaskResult {
  if (task.op === "getTime") {
    try {
      return {
        id: task.id,
        statusCode: 0,
        statusMessage: "",
        data: {
          // getAbsoluteTime() ≈ socket-be's `time query gametime`
          absoluteTime: world.getAbsoluteTime(),
          timeOfDay: world.getTimeOfDay(),
          day: world.getDay(),
        },
      };
    } catch (e) {
      return { id: task.id, statusCode: -1, statusMessage: String(e) };
    }
  }
  return { id: task.id, statusCode: -1, statusMessage: "Unknown worldOp" };
}

async function executeTask(task: Task): Promise<TaskResult> {
  switch (task.type) {
    case "cmd":
      return Promise.resolve(handleCmd(task));
    case "playerOp":
      return handlePlayerOp(task);
    case "dimQuery":
      return Promise.resolve(handleDimQuery(task));
    case "worldOp":
      return Promise.resolve(handleWorldOp(task));
  }
}

// ─── Poll loop ────────────────────────────────────────────────────────────────

let polling = false;
let registered = false;

/**
 * One self-healing cycle: (re)register with the bridge if needed, then poll
 * and execute tasks.
 *
 * The bridge runs as an ephemeral container that is recreated on every MCP
 * session (see .mcp.json), so registration is NOT one-shot: whenever a poll
 * fails (bridge gone) or the bridge reports it doesn't know this pack
 * (connected:false — a fresh container), we drop `registered` and re-send
 * hello on the next tick. A single interval drives this; there is never a
 * second poll loop to leak.
 */
async function tick(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    if (!registered) {
      try {
        await sendHello();
        registered = true;
      } catch {
        return; // bridge not up yet; retry next tick
      }
    }

    const res = await poll();
    if (res === null || !res.connected) {
      // Bridge gone, or a new bridge container that hasn't seen our hello.
      registered = false;
      return;
    }
    if (res.tasks.length === 0) return;

    const results: TaskResult[] = [];
    for (const task of res.tasks) {
      results.push(await executeTask(task));
    }
    await post("/api/results", results);
  } catch {
    // Any unexpected failure: force re-registration on the next tick.
    registered = false;
  } finally {
    polling = false;
  }
}

// ─── Hello / registration ─────────────────────────────────────────────────────

function buildPackPlayer(p: Player): Record<string, unknown> {
  return {
    name: p.name,
    xuid: p.id, // scripting API uses id, not xuid
    isLocalPlayer: false,
    isValid: p.isValid,
    isLoaded: true,
    rawName: p.nameTag || p.name,
    uniqueId: p.id,
    uuid: p.id,
    deviceId: p.id,
  };
}

async function sendHello(): Promise<void> {
  const players = world.getPlayers();
  const localPlayer = players[0] ?? null;

  await post("/api/hello", {
    packVersion: PACK_VERSION,
    worldName: "BDS World",
    localPlayer: localPlayer ? buildPackPlayer(localPlayer) : null,
    players: players.map(buildPackPlayer),
  });
}

// ─── Event subscriptions ──────────────────────────────────────────────────────

world.afterEvents.playerJoin.subscribe((ev) => {
  void post("/api/event", {
    type: "playerJoin",
    playerName: ev.playerName,
  });
});

world.afterEvents.playerLeave.subscribe((ev) => {
  void post("/api/event", {
    type: "playerLeave",
    playerName: ev.playerName,
  });
});

// ─── Startup ──────────────────────────────────────────────────────────────────

// Single driver: registers, polls, and re-registers on bridge loss. Runs
// every POLL_INTERVAL_TICKS (~150 ms); the `polling` guard prevents overlap.
system.runInterval(() => {
  void tick();
}, POLL_INTERVAL_TICKS);
