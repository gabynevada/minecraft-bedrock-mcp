import { getOverworld, workBudget, ok, fail } from "./task-context.js";
import { handleBlockQueryOp, handleBlockWriteOp, handleBlockWriteBatch, } from "./block-ops.js";
import { PACK_CAPABILITIES, PACK_REVISION, PACK_LIMITS, supportsRevision, } from "./task-protocol.js";
import { handleJob, jobs as jobEngine } from "./job-runtime.js";
import { entityVisual } from "./entity-visual.js";
import { EntityGroups } from "./entity-groups.js";
import { handleAgent, agentGeneration } from "./agent-controller.js";
import { takeAgentChanges, takeJobCompletions } from "./agent-events.js";
import { glanceProjection, } from "./agent-protocol.js";
import { viewAxes } from "./agent-observation.js";
import { handleBiomeOp } from "./biome-ops.js";
import { ReadInbox, runTaskBatch, flushBeforeTask } from "./task-results.js";
import { ResultOutbox } from "./result-outbox.js";
/**
 * Minecraft MCP Bridge — Behavior Pack Entry Point
 *
 * This script runs inside Bedrock Dedicated Server (BDS) as a behavior pack.
 * On world load it registers with the MCP bridge server via HTTP, then polls
 * every tick for pending tasks (commands + rich operations),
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
import { world, system } from "@minecraft/server";
import { http, HttpRequest, HttpRequestMethod, HttpHeader, } from "@minecraft/server-net";
// ─── Configuration ────────────────────────────────────────────────────────────
// The bridge runs as a container on the same Docker network as BDS, joined
// with network-alias "bridge" (see .mcp.json). Docker's embedded DNS resolves
// it regardless of host OS — one canonical address, correct by construction.
const BRIDGE_URL = "http://bridge:8059";
const PACK_VERSION = "1.0.0";
// Poll when the previous cycle completes; large handlers yield across ticks.
const POLL_INTERVAL_TICKS = 1; // ~50 ms
// ─── HTTP helpers ─────────────────────────────────────────────────────────────
let agentEventToken = "";
let modern = false;
let rosterRevision = 0;
let accepted;
function publishEvent(event) {
    if (event.type !== "chat")
        rosterRevision++;
    if (!registered)
        return;
    void post("/api/event", {
        ...event,
        generation: agentGeneration,
        rosterRevision,
    }).catch(() => {
        // The next authoritative snapshot repairs dropped roster changes.
    });
}
const readInbox = new ReadInbox(agentGeneration);
async function post(path, body) {
    return postJson(path, JSON.stringify(body));
}
async function postJson(path, body, next = false) {
    const req = new HttpRequest(`${BRIDGE_URL}${path}`);
    req.method = HttpRequestMethod.Post;
    // A dead HTTP connection must not stall re-registration past the heartbeat.
    req.timeout = 5;
    req.body = body;
    const headers = [new HttpHeader("Content-Type", "application/json")];
    if (path === "/api/results" && agentEventToken) {
        if (next && accepted?.readDispatch !== false)
            headers.push(new HttpHeader("X-MCP-Next", agentEventToken));
        if (readInbox.accepted)
            headers.push(new HttpHeader("X-MCP-Dispatch", readInbox.accepted));
    }
    if ((modern && path !== "/api/hello") ||
        path === "/api/agent-events" ||
        path === "/api/metrics")
        headers.push(new HttpHeader("Authorization", `Bearer ${agentEventToken}`));
    req.headers = headers;
    const response = await http.request(req);
    if (response.status < 200 || response.status >= 300)
        throw new Error(`Bridge POST ${path} failed: HTTP ${response.status}`);
    return response.body;
}
/**
 * Polls the bridge. Returns the parsed response (including the bridge's view
 * of whether *this* pack is registered), or null on any network/HTTP error
 * (bridge gone — e.g. the MCP session ended and its container was removed).
 */
async function poll() {
    try {
        const req = new HttpRequest(`${BRIDGE_URL}/api/poll`);
        req.method = HttpRequestMethod.Get;
        req.timeout = 3;
        // Older bridges ignore this opt-in header and reply immediately.
        if (agentEventToken) {
            const headers = [new HttpHeader("X-MCP-Poll", agentEventToken)];
            if (readInbox.accepted)
                headers.push(new HttpHeader("X-MCP-Dispatch", readInbox.accepted));
            req.headers = headers;
        }
        const res = await http.request(req);
        if (res.status !== 200)
            return null;
        const body = JSON.parse(res.body);
        return {
            tasks: body.dispatch
                ? readInbox.accept(body.dispatch)
                : (body.tasks ?? []),
            connected: body.connected !== false,
        };
    }
    catch {
        return null;
    }
}
// ─── Task handlers ────────────────────────────────────────────────────────────
function handleCmd(task) {
    try {
        const result = getOverworld().runCommand(task.cmd);
        return {
            id: task.id,
            statusCode: result.successCount > 0 ? 0 : -1,
            statusMessage: result.successCount > 0
                ? `Command succeeded (${result.successCount} result(s)).`
                : "Command reported zero successful results; its condition may not match or the requested blocks may already be present.",
            data: { command: task.cmd, successCount: result.successCount },
        };
    }
    catch (e) {
        return {
            id: task.id,
            statusCode: -1,
            statusMessage: String(e),
        };
    }
}
function findPlayer(name) {
    return world.getPlayers().find((p) => p.name === name);
}
async function handlePlayerOp(task) {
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
                    // yRot is Minecraft yaw.
                    data: {
                        yRot: rot.y,
                        xRot: rot.x,
                        dimension: player.dimension.id,
                        location: { ...player.location },
                    },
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
                // The scripting API does not expose player network latency.
                return {
                    id: task.id,
                    statusCode: 0,
                    statusMessage: "Player ping is unavailable in the scripting API",
                    data: null,
                };
            }
            case "getAbilities": {
                return {
                    id: task.id,
                    statusCode: -1,
                    statusMessage: "ABILITY_READ_UNSUPPORTED: the scripting API does not expose these ability flags",
                };
            }
            case "getInventory": {
                // EntityInventoryComponent is available in @minecraft/server stable
                const inv = player.getComponent("inventory");
                const items = [];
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
    }
    catch (e) {
        return { id: task.id, statusCode: -1, statusMessage: String(e) };
    }
}
function handleDimQuery(task) {
    if (task.query === "getTopSolidBlock") {
        try {
            const yMax = task.yMax ?? 319;
            // getTopmostBlock returns the highest non-air block at (x, z) below yMax.
            const block = getOverworld().getTopmostBlock({ x: task.x, z: task.z }, yMax);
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
        }
        catch (error) {
            return fail(task.id, `SURFACE_UNAVAILABLE: ${String(error)}`);
        }
        return {
            id: task.id,
            statusCode: -1,
            statusMessage: "SURFACE_NOT_FOUND: no loaded surface was observed at these coordinates",
        };
    }
    return { id: task.id, statusCode: -1, statusMessage: "Unknown dimQuery" };
}
function handleWorldOp(task) {
    if (task.op === "getTime") {
        try {
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "",
                data: {
                    // Absolute time is the engine's `time query gametime` value.
                    absoluteTime: world.getAbsoluteTime(),
                    timeOfDay: world.getTimeOfDay(),
                    day: world.getDay(),
                },
            };
        }
        catch (e) {
            return { id: task.id, statusCode: -1, statusMessage: String(e) };
        }
    }
    return { id: task.id, statusCode: -1, statusMessage: "Unknown worldOp" };
}
const TICKS_PER_SECOND = 20;
const MAX_ENTITIES = 64;
function handleEffectOp(task) {
    const player = findPlayer(task.playerName);
    if (!player)
        return fail(task.id, `Player ${task.playerName} not found`);
    try {
        switch (task.op) {
            case "add": {
                if (!task.effect)
                    return fail(task.id, "effect is required for add");
                const ticks = Math.max(1, Math.round((task.duration ?? 30) * TICKS_PER_SECOND));
                player.addEffect(task.effect, ticks, {
                    amplifier: task.amplifier ?? 0,
                    showParticles: task.showParticles !== false,
                });
                return ok(task.id, { applied: true });
            }
            case "list": {
                const effects = player.getEffects().map((e) => ({
                    type: e.typeId,
                    duration: e.duration,
                    amplifier: e.amplifier,
                }));
                return ok(task.id, { effects });
            }
            case "remove": {
                if (!task.effect)
                    return fail(task.id, "effect is required for remove");
                const removed = player.removeEffect(task.effect);
                return ok(task.id, { removed });
            }
            case "clear": {
                let count = 0;
                for (const e of player.getEffects()) {
                    if (player.removeEffect(e.typeId))
                        count++;
                }
                return ok(task.id, { cleared: count });
            }
        }
    }
    catch (e) {
        return fail(task.id, String(e));
    }
}
const entityGroups = new EntityGroups({
    // IDs may come from installed packs; the native call validates availability.
    spawn: (type, position, options) => getOverworld().spawnEntity(type, position, options),
    get: (id) => world.getEntity(id),
    checkpoint: () => workBudget.checkpoint(),
});
async function handleEntityOp(task) {
    try {
        if (["spawn_owned", "group_query", "group_remove"].includes(task.op)) {
            if (!task.owner || !task.groupId)
                return fail(task.id, "ENTITY_GROUP_CONTEXT_REQUIRED");
            if (task.op === "spawn_owned") {
                if (!task.entityType || !task.positions)
                    return fail(task.id, "INVALID_ENTITY_GROUP");
                return ok(task.id, await entityGroups.spawn(task.owner, task.groupId, task.entityType, task.positions));
            }
            return ok(task.id, task.op === "group_query"
                ? entityGroups.query(task.owner, task.groupId)
                : entityGroups.remove(task.owner, task.groupId));
        }
        const opts = {};
        if (task.entityType)
            opts.type = task.entityType;
        if (task.tags && task.tags.length > 0)
            opts.tags = task.tags;
        let location = task.location;
        if (!location &&
            (task.maxDistance !== undefined || task.closest !== undefined)) {
            const first = world.getPlayers()[0];
            if (!first)
                return fail(task.id, "No player online to resolve the entity search origin. Pass x, y, z.");
            location = first.location;
        }
        if (location)
            opts.location = location;
        if (task.maxDistance !== undefined)
            opts.maxDistance = task.maxDistance;
        if (task.closest !== undefined)
            opts.closest = task.closest;
        const box = task.op === "query" ? task.sceneBounds : undefined;
        if (box) {
            const { min, max } = box;
            opts.location = min;
            opts.volume = { x: max.x - min.x, y: max.y - min.y, z: max.z - min.z };
            delete opts.maxDistance;
        }
        const entities = getOverworld().getEntities(opts);
        if (task.op === "count") {
            return ok(task.id, { count: entities.length });
        }
        if (task.op === "query") {
            // Native volume queries intersect hitboxes. Match the exact point
            // convention of the scan before applying the response limit.
            const list = [];
            let count = 0;
            for (const e of entities) {
                if (!box && count === MAX_ENTITIES) {
                    count = entities.length;
                    break;
                }
                const { x, y, z } = e.location;
                if (box &&
                    (x < box.min.x ||
                        x >= box.max.x ||
                        y < box.min.y ||
                        y > box.max.y ||
                        z < box.min.z ||
                        z >= box.max.z))
                    continue;
                count++;
                if (count <= MAX_ENTITIES)
                    list.push({
                        id: e.id,
                        typeId: e.typeId,
                        location: { x, y, z },
                        nameTag: e.nameTag,
                        visual: entityVisual(e),
                    });
            }
            return ok(task.id, {
                entities: list,
                count,
                truncated: count > MAX_ENTITIES,
            });
        }
        if (task.op === "remove") {
            let count = 0;
            for (const e of entities) {
                try {
                    // Players cannot be removed via the scripting API; skip them.
                    if (e.typeId === "minecraft:player")
                        continue;
                    e.remove();
                    count++;
                }
                catch {
                    // Entity already gone / unremovable — skip.
                }
            }
            return ok(task.id, { removed: count });
        }
        if (task.op === "tag_add" || task.op === "tag_remove") {
            if (!task.tagName)
                return fail(task.id, "tagName is required for tag ops");
            let count = 0;
            for (const e of entities) {
                try {
                    if (task.op === "tag_add")
                        e.addTag(task.tagName);
                    else
                        e.removeTag(task.tagName);
                    count++;
                }
                catch {
                    // Skip entities that reject the tag mutation.
                }
            }
            return ok(task.id, { affected: count });
        }
        return fail(task.id, `Unknown entityOp: ${String(task.op)}`);
    }
    catch (e) {
        return fail(task.id, String(e));
    }
}
function handleSoundOp(task) {
    try {
        if (task.op === "play_player") {
            if (!task.playerName)
                return fail(task.id, "playerName is required for play_player");
            const player = findPlayer(task.playerName);
            if (!player)
                return fail(task.id, `Player ${task.playerName} not found`);
            player.playSound(task.sound, {
                ...(task.volume !== undefined ? { volume: task.volume } : {}),
                ...(task.pitch !== undefined ? { pitch: task.pitch } : {}),
                ...(task.location ? { location: task.location } : {}),
            });
            return ok(task.id, { played: true });
        }
        if (task.op === "play_world") {
            if (!task.location)
                return fail(task.id, "location is required for play_world");
            getOverworld().playSound(task.sound, task.location, {
                ...(task.volume !== undefined ? { volume: task.volume } : {}),
                ...(task.pitch !== undefined ? { pitch: task.pitch } : {}),
            });
            return ok(task.id, { played: true });
        }
        return fail(task.id, `Unknown soundOp: ${String(task.op)}`);
    }
    catch (e) {
        return fail(task.id, String(e));
    }
}
function handlePersistOp(task) {
    try {
        if (task.key?.startsWith("mcp_agents:") &&
            ["set", "delete"].includes(task.op))
            return fail(task.id, "RESERVED_NAMESPACE");
        let target;
        if (task.scope === "world") {
            target = world;
        }
        else {
            if (!task.playerName)
                return fail(task.id, "playerName is required for player scope");
            const player = findPlayer(task.playerName);
            if (!player)
                return fail(task.id, `Player ${task.playerName} not found`);
            target = player;
        }
        switch (task.op) {
            case "get": {
                if (!task.key)
                    return fail(task.id, "key is required for get");
                const value = target.getDynamicProperty(task.key);
                return ok(task.id, { value: value ?? null });
            }
            case "set": {
                if (!task.key)
                    return fail(task.id, "key is required for set");
                target.setDynamicProperty(task.key, task.value);
                return ok(task.id, { set: true });
            }
            case "delete": {
                if (!task.key)
                    return fail(task.id, "key is required for delete");
                target.setDynamicProperty(task.key, undefined);
                return ok(task.id, { deleted: true });
            }
            case "list_keys": {
                return ok(task.id, { keys: target.getDynamicPropertyIds() });
            }
        }
    }
    catch (e) {
        return fail(task.id, String(e));
    }
}
function handleScoreboardOp(task) {
    try {
        switch (task.op) {
            case "getObjectives": {
                const objectives = world.scoreboard.getObjectives().map((o) => ({
                    id: o.id,
                    displayName: o.displayName,
                }));
                return ok(task.id, { objectives });
            }
            case "getScore": {
                if (!task.objectiveId || !task.player) {
                    return fail(task.id, "objectiveId and player required");
                }
                const objective = world.scoreboard.getObjective(task.objectiveId);
                if (!objective)
                    return fail(task.id, `Objective ${task.objectiveId} not found`);
                const participant = findPlayer(task.player) ?? task.player;
                const score = objective.getScore(participant);
                return ok(task.id, { score: score ?? 0 });
            }
            case "getScores": {
                if (!task.player)
                    return fail(task.id, "player required");
                const scores = [];
                for (const obj of world.scoreboard.getObjectives()) {
                    const participant = findPlayer(task.player) ?? task.player;
                    const score = obj.getScore(participant);
                    if (score !== undefined)
                        scores.push({ objective: obj.id, score });
                }
                return ok(task.id, { scores });
            }
        }
    }
    catch (e) {
        return fail(task.id, String(e));
    }
}
// Derive the camera exclusively from the authorized character. The normal
// view handler retains its ray cap, glass handling and cooperative tick budget.
async function glance(task, initial) {
    const first = initial.data;
    const { eye, yaw, pitch } = first.camera;
    const cast = await handleBlockQueryOp({
        type: "blockQueryOp",
        op: "view",
        id: task.id,
        eye,
        ...viewAxes(yaw, Math.max(-89, Math.min(89, pitch))),
        ...glanceProjection,
    });
    // The ray caster may yield. Recheck access and sample the same agent
    // after a tick change. Never attach a previous pose to a different view.
    const id = first.self.agent_id;
    if (!id)
        return initial;
    const latest = first.tick === system.currentTick
        ? initial
        : handleAgent({
            ...task,
            identity: id,
            input: { action: "status", agent_id: id },
        });
    if (latest.statusCode < 0 || cast.statusCode < 0)
        return latest;
    const sample = latest.data;
    const camera = sample.camera;
    if (first.self.agent_id !== sample.self.agent_id ||
        first.self.entity_id !== sample.self.entity_id ||
        Math.abs(yaw - camera.yaw) > 1 ||
        Math.abs(pitch - camera.pitch) > 1 ||
        Math.hypot(eye.x - camera.eye.x, eye.y - camera.eye.y, eye.z - camera.eye.z) > 0.1)
        return latest;
    return { ...latest, data: { ...sample, glance: cast.data } };
}
async function executeTask(task) {
    const pause = workBudget.checkpoint();
    if (pause)
        await pause;
    switch (task.type) {
        case "jobOp":
            return Promise.resolve(handleJob(task));
        case "agentOp": {
            const result = handleAgent(task);
            if (task.op === "observe" &&
                task.observation_profile === "glance" &&
                result.statusCode >= 0)
                return glance(task, result);
            const state = result.data;
            if (result.statusCode >= 0 &&
                state?.entity_id &&
                (task.input.action === "rename" || task.input.action === "join")) {
                const p = world.getPlayers().find((p) => p.id === state.entity_id);
                if (p)
                    publishEvent({
                        type: "playerUpdate",
                        playerName: p.name,
                        player: buildPackPlayer(p),
                    });
            }
            return result;
        }
        case "cmd":
            return Promise.resolve(handleCmd(task));
        case "playerOp":
            return handlePlayerOp(task);
        case "dimQuery":
            return Promise.resolve(handleDimQuery(task));
        case "worldOp":
            return Promise.resolve(handleWorldOp(task));
        case "effectOp":
            return Promise.resolve(handleEffectOp(task));
        case "entityOp":
            return Promise.resolve(handleEntityOp(task));
        case "blockQueryOp":
            return Promise.resolve(handleBlockQueryOp(task));
        case "soundOp":
            return Promise.resolve(handleSoundOp(task));
        case "persistOp":
            return Promise.resolve(handlePersistOp(task));
        case "blockWriteOp":
            return Promise.resolve(handleBlockWriteOp(task));
        case "blockWriteBatchOp":
            return handleBlockWriteBatch(task);
        case "scoreboardOp":
            return Promise.resolve(handleScoreboardOp(task));
        case "biomeOp":
            return Promise.resolve(handleBiomeOp(task));
    }
}
// ─── Poll loop ────────────────────────────────────────────────────────────────
let polling = false;
let registered = false;
const resultOutbox = new ResultOutbox(Date.now, undefined, (result) => ({
    id: result.id,
    statusCode: result.statusCode,
    statusMessage: result.statusMessage.slice(0, 1024),
    detailUnavailable: true,
    ...(result.notStarted ? { notStarted: true } : {}),
}));
const deliverResults = () => resultOutbox.flush(agentGeneration, (body) => postJson("/api/results", body));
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
async function tick() {
    if (polling)
        return;
    polling = true;
    try {
        if (!registered) {
            try {
                await sendHello();
                registered = true;
            }
            catch {
                return; // bridge not up yet; retry next tick
            }
        }
        // Recover acknowledgements before accepting more work. The outbox lives
        // across reconnects, but is naturally reset when the world generation ends.
        await deliverResults();
        const res = await poll();
        if (res === null || !res.connected) {
            // Bridge gone, or a new bridge container that hasn't seen our hello.
            registered = false;
            return;
        }
        let tasks = res.tasks;
        for (let batch = 1; tasks.length && batch <= 8; batch++) {
            let next = [];
            await runTaskBatch(tasks, async (task) => {
                const started = Date.now();
                const result = await executeTask(task);
                return { ...result, executionMs: Date.now() - started };
            }, async (_, final) => {
                if (!final || batch === 8)
                    return deliverResults();
                await resultOutbox.flush(agentGeneration, async (body) => {
                    const response = JSON.parse(await postJson("/api/results", body, true));
                    if (!response.ok)
                        throw new Error("Missing result acknowledgement");
                    if (response.dispatch)
                        next = readInbox.accept(response.dispatch);
                });
            }, () => Date.now(), flushBeforeTask, (result, remaining) => resultOutbox.retain(result, remaining), {
                underPressure: () => resultOutbox.underPressure,
                skipped: (task) => ({
                    id: task.id,
                    statusCode: -1,
                    statusMessage: "Batch interrupted before execution",
                    notStarted: true,
                }),
            });
            tasks = next;
        }
    }
    catch {
        // Any unexpected failure: force re-registration on the next tick.
        registered = false;
    }
    finally {
        polling = false;
    }
}
// ─── Hello / registration ─────────────────────────────────────────────────────
function buildPackPlayer(p) {
    return {
        name: p.name,
        xuid: null, // Entity IDs are not Xbox account IDs.
        isLocalPlayer: false,
        isValid: p.isValid,
        isLoaded: true,
        rawName: p.nameTag || p.name,
        uniqueId: p.id,
        uuid: null,
        deviceId: null,
    };
}
async function sendHello() {
    const players = world.getPlayers();
    const localPlayer = players[0] ?? null;
    const response = await post("/api/hello", {
        packVersion: PACK_VERSION,
        protocolRevision: PACK_REVISION,
        limits: PACK_LIMITS,
        generation: agentGeneration,
        rosterRevision,
        agentGeneration,
        capabilities: PACK_CAPABILITIES,
        worldName: "BDS World",
        localPlayer: localPlayer ? buildPackPlayer(localPlayer) : null,
        players: players.map(buildPackPlayer),
    });
    const reply = JSON.parse(response);
    modern = supportsRevision(reply);
    if (reply.protocolRevision !== undefined &&
        (!modern || !reply.agentEventToken || !reply.capabilities?.resultReceipts))
        throw new Error("Incompatible bridge registration");
    agentEventToken = reply.agentEventToken ?? "";
    accepted = reply.capabilities;
}
// ─── Event subscriptions ──────────────────────────────────────────────────────
world.afterEvents.entityDie.subscribe((ev) => {
    entityGroups.confirmedDeath(ev.deadEntity.id);
});
world.afterEvents.playerSpawn.subscribe((ev) => {
    publishEvent({
        type: ev.initialSpawn ? "playerJoin" : "playerUpdate",
        playerName: ev.player.name,
        player: buildPackPlayer(ev.player),
    });
});
world.afterEvents.playerLeave.subscribe((ev) => {
    publishEvent({
        type: "playerLeave",
        playerName: ev.playerName,
    });
});
world.beforeEvents.chatSend?.subscribe((ev) => {
    publishEvent({
        type: "chat",
        sender: ev.sender.name,
        message: ev.message,
    });
});
// ─── Startup ──────────────────────────────────────────────────────────────────
// Single driver: registers, polls, and re-registers on bridge loss. Runs
// every POLL_INTERVAL_TICKS (~50 ms); the `polling` guard prevents overlap.
let previousTickAt = 0;
let tickIntervals = [];
let metricsPosting = false;
let agentEventsPosting = false;
system.runInterval(() => {
    // Independent of a long task batch; otherwise its completion could delay
    // the very receipt that wakes the controller. Failures reconcile by polling.
    if (registered &&
        agentEventToken &&
        accepted?.agentEvents !== false &&
        !agentEventsPosting) {
        const changes = takeAgentChanges();
        const jobs = accepted?.jobEvents === false ? [] : takeJobCompletions();
        if (changes.length || jobs.length) {
            agentEventsPosting = true;
            void post("/api/agent-events", {
                generation: agentGeneration,
                changes,
                jobs,
            })
                .catch(() => {
                /* bounded heartbeat reconciles a dropped hint */
            })
                .finally(() => {
                agentEventsPosting = false;
            });
        }
    }
    const now = Date.now();
    if (previousTickAt > 0 && tickIntervals.length < 256)
        tickIntervals.push(Math.max(0, now - previousTickAt));
    previousTickAt = now;
    // Wall-clock tick intervals, not CPU/MSPT. Bound memory and keep telemetry
    // out of block/raycast loops. This heartbeat also covers long native tasks.
    if (registered && tickIntervals.length >= 100 && !metricsPosting) {
        const sample = tickIntervals;
        tickIntervals = [];
        metricsPosting = true;
        const players = modern ? world.getPlayers() : [];
        void post("/api/metrics", {
            generation: agentGeneration,
            ...(modern && players.length <= PACK_LIMITS.roster
                ? { rosterRevision, players: players.map(buildPackPlayer) }
                : {}),
            tickIntervalsMs: sample,
            work: {
                ...jobEngine.workload(),
                yields: workBudget.yields,
                compactedReceipts: resultOutbox.compacted,
                expiredReceipts: resultOutbox.expired,
            },
        })
            .catch(() => {
            /* diagnostics are best-effort; polling owns reconnect */
        })
            .finally(() => {
            metricsPosting = false;
        });
    }
    void tick();
}, POLL_INTERVAL_TICKS);
