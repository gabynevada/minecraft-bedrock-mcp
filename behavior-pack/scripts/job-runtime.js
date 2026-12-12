import { buildCell } from "./agent-build.js";
import { gameplayPolicyError } from "./agent-protocol.js";
import { resolveBlockPermutation } from "./block-permutation.js";
import { world, system, BlockVolume, BlockTypes } from "@minecraft/server";
import { acquireAgentJob, jobPlayer, handleAgent, agentGeneration, } from "./agent-controller.js";
import { notifyJobCompletion } from "./agent-events.js";
import { JobEngine } from "./job-engine.js";
const dimension = () => world.getDimension("overworld");
function actorCall(c, op, input = c.actor.input, ephemeral = false) {
    const r = handleAgent({ ...c.actor, op, input, expires: Date.now() + 9000 }, ephemeral);
    if (r.statusCode < 0)
        throw new Error(r.statusMessage);
    return r.data;
}
function bounds(op) {
    if (op.type === "set")
        return [op.position];
    if (op.type === "fill")
        return [op.from, op.to];
    if (op.type !== "command")
        return [];
    const tokens = op.command.replace(/^\//, "").trim().split(/\s+/);
    const positions = {
        setblock: [1],
        fill: [1, 4],
        summon: [2],
        clone: [1, 4, 7],
    };
    const result = [];
    for (const offset of positions[tokens[0]] ?? []) {
        const coords = tokens.slice(offset, offset + 3);
        if (coords.length !== 3 || coords.some((x) => !/^-?\d+(\.\d+)?$/.test(x)))
            return [];
        result.push({
            x: Math.floor(Number(coords[0])),
            y: Math.floor(Number(coords[1])),
            z: Math.floor(Number(coords[2])),
        });
    }
    if (tokens[0] === "clone" && result.length === 3) {
        const [a, b, c] = result;
        result.push({
            x: c.x + Math.abs(b.x - a.x),
            y: c.y + Math.abs(b.y - a.y),
            z: c.z + Math.abs(b.z - a.z),
        });
    }
    return result;
}
function loaded(points) {
    if (!points.length)
        return true;
    const minX = Math.min(...points.map((p) => p.x)), maxX = Math.max(...points.map((p) => p.x));
    const minZ = Math.min(...points.map((p) => p.z)), maxZ = Math.max(...points.map((p) => p.z));
    const chunks = (Math.floor(maxX / 16) - Math.floor(minX / 16) + 1) *
        (Math.floor(maxZ / 16) - Math.floor(minZ / 16) + 1);
    if (chunks > 64)
        throw new Error("REGION_TOO_LARGE: partition work into at most 64 chunks per operation");
    for (let x = Math.floor(minX / 16); x <= Math.floor(maxX / 16); x++)
        for (let z = Math.floor(minZ / 16); z <= Math.floor(maxZ / 16); z++) {
            try {
                if (!dimension().getBlock({ x: x * 16, y: points[0].y, z: z * 16 })
                    ?.isValid)
                    return false;
            }
            catch {
                return false;
            }
        }
    return true;
}
let sequence = 0;
const runtime = {
    completed: notifyJobCompletion,
    transferredAgent: (context) => context.actor?.input.agent_id,
    acquire(task) {
        const c = {
            area: `mcpjob_${sequence++}`,
            loaded: false,
            renewed: 0,
        };
        if (task.input.kind === "agent") {
            if (!task.actor)
                throw new Error("AGENT_CONTEXT_REQUIRED");
            c.actor = acquireAgentJob(task.actor, `job:${task.input.job_id}`);
        }
        else if (task.scope.startsWith("agent:"))
            throw new Error("OPERATION_FORBIDDEN");
        return c;
    },
    heartbeat(context) {
        const c = context;
        if (c.actor && Date.now() - c.renewed > 3000) {
            actorCall(c, "lease");
            c.renewed = Date.now();
        }
    },
    start(op, index, context) {
        const c = context;
        if (op.type === "build") {
            const actor = c.actor;
            if (!actor)
                throw new Error("AGENT_CONTEXT_REQUIRED");
            if (!BlockTypes.get(op.block.includes(":") ? op.block : "minecraft:" + op.block))
                return {
                    poll: () => ({ success: false, message: "INVALID_BLOCK" }),
                    cancel() { },
                };
            let step = 0;
            return buildCell(op, {
                player: () => jobPlayer(actor),
                tick: () => system.currentTick,
                run(input) {
                    const r = handleAgent({
                        ...actor,
                        op: "command",
                        expires: Date.now() + 9000,
                        input: {
                            ...input,
                            agent_id: actor.identity,
                            request_id: actor.owner + ":" + index + ":" + step++,
                        },
                    }, true);
                    const a = r.data?.action;
                    if (!a)
                        throw new Error(r.statusMessage);
                    return a;
                },
                cancel(action_id) {
                    actorCall(c, "cancel", { ...actor.input, action_id });
                },
            });
        }
        let action;
        let done;
        let loadingAt;
        let removedTick = -1;
        return {
            poll() {
                if (done)
                    return done;
                try {
                    if (op.type === "agent") {
                        if (![
                            "navigate",
                            "move",
                            "turn",
                            "jump",
                            "equip",
                            "mine",
                            "place",
                            "interact",
                            "use",
                            "attack",
                            "respawn",
                        ].includes(op.input.action) ||
                            op.input.agent !== undefined ||
                            op.input.agent_id !== undefined ||
                            op.input.request_id !== undefined ||
                            gameplayPolicyError(op.input))
                            throw new Error("OPERATION_FORBIDDEN");
                        if (!action) {
                            const state = actorCall(c, "command", {
                                ...op.input,
                                agent_id: c.actor.identity,
                                request_id: `${c.actor.owner}:${index}`,
                            }, true);
                            action = state.action;
                        }
                        if (["running", "queued"].includes(action.state))
                            return undefined;
                        return {
                            success: action.state === "completed",
                            message: action.reason ?? action.state,
                            data: action.evidence,
                        };
                    }
                    const points = bounds(op);
                    if (!loaded(points)) {
                        if (loadingAt === undefined) {
                            if (c.loaded) {
                                dimension().runCommand(`tickingarea remove ${c.area}`);
                                c.loaded = false;
                                removedTick = system.currentTick;
                                return undefined;
                            }
                            if (removedTick === system.currentTick)
                                return undefined;
                            c.area = `mcpjob_${sequence++}`;
                            const min = {
                                x: Math.min(...points.map((p) => p.x)),
                                y: Math.min(...points.map((p) => p.y)),
                                z: Math.min(...points.map((p) => p.z)),
                            };
                            const max = {
                                x: Math.max(...points.map((p) => p.x)),
                                y: Math.max(...points.map((p) => p.y)),
                                z: Math.max(...points.map((p) => p.z)),
                            };
                            dimension().runCommand(`tickingarea add ${min.x} ${min.y} ${min.z} ${max.x} ${max.y} ${max.z} ${c.area}`);
                            // Ticking-area commands can report zero while asynchronously loading.
                            // Verify block validity before mutating, and clean up this name either way.
                            c.loaded = true;
                            loadingAt = Date.now();
                        }
                        if (Date.now() - loadingAt > 10000)
                            throw new Error("CHUNK_LOAD_TIMEOUT");
                        return undefined;
                    }
                    if (op.type === "command") {
                        const r = dimension().runCommand(op.command.replace(/^\//, ""));
                        done = {
                            success: r.successCount > 0,
                            message: r.successCount > 0
                                ? "ok"
                                : "Command reported zero successful results",
                        };
                    }
                    else {
                        const permutation = resolveBlockPermutation(op.block, op.states);
                        if (op.type === "set")
                            dimension().setBlockPermutation(op.position, permutation);
                        else
                            dimension().fillBlocks(new BlockVolume(op.from, op.to), permutation);
                        done = { success: true };
                    }
                }
                catch (e) {
                    done = { success: false, message: String(e) };
                }
                return done;
            },
            cancel() {
                if (action && ["running", "queued"].includes(action.state)) {
                    try {
                        actorCall(c, "cancel", {
                            ...c.actor.input,
                            action_id: action.action_id,
                        });
                    }
                    catch {
                        return { success: false, message: "CANCEL_OUTCOME_UNKNOWN" };
                    }
                }
                if (action)
                    return {
                        success: action.state === "completed",
                        message: action.reason ?? action.state,
                        data: action.evidence,
                    };
                return undefined;
            },
        };
    },
    release(context) {
        const c = context;
        if (c.actor) {
            try {
                actorCall(c, "release");
            }
            catch {
                /* watchdog */
            }
        }
        if (c.loaded) {
            try {
                dimension().runCommand(`tickingarea remove ${c.area}`);
            }
            catch {
                /* best effort */
            }
        }
    },
};
export const jobs = new JobEngine(agentGeneration, runtime);
system.runInterval(() => jobs.tick(), 1);
export function handleJob(task) {
    const result = jobs.handle(task);
    return {
        id: task.id,
        statusCode: result.success ? 0 : -1,
        statusMessage: result.message ?? "Job state",
        data: result.data,
    };
}
