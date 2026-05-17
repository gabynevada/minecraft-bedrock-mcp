/**
 * Compiled output of behavior-pack/src/main.ts
 * Auto-generated — edit src/main.ts and run `npm run build` to regenerate.
 */

import { world, system } from "@minecraft/server";
import { http, HttpRequest, HttpRequestMethod, HttpHeader } from "@minecraft/server-net";

const BRIDGE_URL = "http://localhost:8059";
const PACK_VERSION = "1.0.0";
const POLL_INTERVAL_TICKS = 3;

async function post(path, body) {
  const req = new HttpRequest(`${BRIDGE_URL}${path}`);
  req.method = HttpRequestMethod.Post;
  req.body = JSON.stringify(body);
  req.headers = [new HttpHeader("Content-Type", "application/json")];
  await http.request(req);
}

async function pollTasks() {
  const req = new HttpRequest(`${BRIDGE_URL}/api/poll`);
  req.method = HttpRequestMethod.Get;
  const res = await http.request(req);
  if (res.status !== 200) return [];
  const body = JSON.parse(res.body);
  return body.tasks ?? [];
}

const overworld = world.getDimension("overworld");

function handleCmd(task) {
  try {
    const result = overworld.runCommand(task.cmd);
    return { id: task.id, statusCode: result.successCount > 0 ? 0 : -1, statusMessage: "" };
  } catch (e) {
    return { id: task.id, statusCode: -1, statusMessage: String(e) };
  }
}

function findPlayer(name) {
  return world.getPlayers().find((p) => p.name === name);
}

async function handlePlayerOp(task) {
  const player = findPlayer(task.playerName);
  if (!player) {
    return { id: task.id, statusCode: -1, statusMessage: `Player ${task.playerName} not found` };
  }
  try {
    switch (task.op) {
      case "getLocation": {
        const loc = player.location;
        return { id: task.id, statusCode: 0, statusMessage: "", data: { x: loc.x, y: loc.y, z: loc.z } };
      }
      case "query": {
        const rot = player.getRotation();
        return { id: task.id, statusCode: 0, statusMessage: "", data: { yRot: rot.y, xRot: rot.x } };
      }
      case "getTags": {
        return { id: task.id, statusCode: 0, statusMessage: "", data: player.getTags() };
      }
      case "getPing": {
        return { id: task.id, statusCode: 0, statusMessage: "", data: 0 };
      }
      case "getAbilities": {
        return {
          id: task.id, statusCode: 0, statusMessage: "",
          data: { mayfly: false, worldbuilder: false, mute: false }
        };
      }
      case "getInventory": {
        const inv = player.getComponent("inventory");
        const items = [];
        if (inv?.container) {
          for (let i = 0; i < inv.container.size; i++) {
            const item = inv.container.getItem(i);
            if (item) {
              items.push({ slot: i, typeId: item.typeId, amount: item.amount, ...(item.nameTag ? { nameTag: item.nameTag } : {}) });
            }
          }
        }
        return { id: task.id, statusCode: 0, statusMessage: "", data: items };
      }
      default:
        return { id: task.id, statusCode: -1, statusMessage: `Unknown playerOp: ${task.op}` };
    }
  } catch (e) {
    return { id: task.id, statusCode: -1, statusMessage: String(e) };
  }
}

function handleDimQuery(task) {
  if (task.query === "getTopSolidBlock") {
    try {
      const yMax = task.yMax ?? 320;
      const block = overworld.getTopmostBlock({ x: task.x, z: task.z }, yMax);
      if (block) {
        return {
          id: task.id, statusCode: 0, statusMessage: "",
          data: { blockName: block.typeId, location: { x: block.location.x, y: block.location.y, z: block.location.z } }
        };
      }
    } catch (_) {
      // getTopmostBlock may not be available; fall through to default
    }
    return { id: task.id, statusCode: 0, statusMessage: "", data: { blockName: "minecraft:air", location: { x: task.x, y: 0, z: task.z } } };
  }
  return { id: task.id, statusCode: -1, statusMessage: "Unknown dimQuery" };
}

async function executeTask(task) {
  switch (task.type) {
    case "cmd": return handleCmd(task);
    case "playerOp": return handlePlayerOp(task);
    case "dimQuery": return handleDimQuery(task);
    default: return { id: task.id, statusCode: -1, statusMessage: "Unknown task type" };
  }
}

let polling = false;

async function pollAndExecute() {
  if (polling) return;
  polling = true;
  try {
    const tasks = await pollTasks();
    if (tasks.length === 0) return;
    const results = [];
    for (const task of tasks) {
      results.push(await executeTask(task));
    }
    await post("/api/results", results);
  } catch (_) {
    // Network errors are silent — bridge may be temporarily unavailable.
  } finally {
    polling = false;
  }
}

function buildPackPlayer(p) {
  return {
    name: p.name,
    xuid: p.id,
    isLocalPlayer: false,
    isValid: p.isValid(),
    isLoaded: true,
    rawName: p.nameTag || p.name,
    uniqueId: p.id,
    uuid: p.id,
    deviceId: p.id,
  };
}

async function sendHello() {
  const players = world.getPlayers();
  const localPlayer = players[0] ?? null;
  await post("/api/hello", {
    packVersion: PACK_VERSION,
    worldName: "BDS World",
    localPlayer: localPlayer ? buildPackPlayer(localPlayer) : null,
    players: players.map(buildPackPlayer),
  });
}

world.afterEvents.playerJoin.subscribe((ev) => {
  post("/api/event", { type: "playerJoin", playerName: ev.playerName }).catch(() => {});
});

world.afterEvents.playerLeave.subscribe((ev) => {
  post("/api/event", { type: "playerLeave", playerName: ev.playerName }).catch(() => {});
});

let registered = false;
let reconnectDelay = 20;

system.runInterval(() => {
  if (reconnectDelay > 0) {
    reconnectDelay--;
    return;
  }
  if (!registered) {
    (async () => {
      try {
        await sendHello();
        registered = true;
        system.runInterval(() => { pollAndExecute().catch(() => {}); }, POLL_INTERVAL_TICKS);
      } catch (_) {
        reconnectDelay = 20;
      }
    })().catch(() => {});
  }
}, 1);
