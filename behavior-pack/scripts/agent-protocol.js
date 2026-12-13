/** Fixed camera bounds shared by the native sampler and bridge renderer. */
const glanceWidth = 48, glanceHeight = 27, glanceTanX = Math.tan((40 * Math.PI) / 180);
export const glanceProjection = {
    width: glanceWidth,
    height: glanceHeight,
    maxDistance: 16,
    tanX: glanceTanX,
    tanY: (glanceTanX * glanceHeight) / glanceWidth,
};
/** Restricted gameplay policy shared verbatim by bridge and pack. */
export const gameplayActions = [
    "behavior",
    "create",
    "release",
    "list",
    "join",
    "rename",
    "appearance",
    "status",
    "inventory",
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
    "stop",
    "respawn",
    "batch",
];
export function gameplayPolicyError(input) {
    if (!gameplayActions.includes(input.action))
        return "FORBIDDEN_ACTION";
    if (input.spawn !== undefined)
        return "SPAWN_OVERRIDE_FORBIDDEN";
    if (input.action === "batch") {
        if (!input.steps?.length || input.steps.length > 64)
            return "INVALID_BATCH";
        for (const step of input.steps) {
            if ([
                "create",
                "release",
                "list",
                "join",
                "status",
                "inventory",
                "stop",
                "batch",
            ].includes(step.action) ||
                step.agent !== undefined ||
                step.agent_id !== undefined ||
                step.request_id !== undefined)
                return "INVALID_BATCH";
            const reason = gameplayPolicyError(step);
            if (reason)
                return reason;
        }
    }
    return undefined;
}
/** Vanilla hostile types eligible for a guarded Player Mode attack. */
export const defensiveMobs = [
    "husk",
    "zombie",
    "zombie_villager",
    "drowned",
    "skeleton",
    "stray",
    "bogged",
];
export const playerRecipes = [
    "oak_planks",
    "stick",
    "crafting_table",
    "torch",
];
/** Same allowlist at both trust boundaries. No caller-supplied world targets,
 * guards, arbitrary sub-actions or privileged fields, even in a queued step. */
export function playerPolicyError(input, id, op = "command") {
    const denied = "PLAYER_ACTION_FORBIDDEN";
    if (!id ||
        input.agent_id !== id ||
        (op !== "command" &&
            (!["lease", "cancel", "release", "perception", "observe"].includes(op) ||
                input.action !== "status")))
        return denied;
    function valid(a, step) {
        const keys = (extra = []) => Object.keys(a).every((k) => k === "action" ||
            extra.includes(k) ||
            (!step && ["request_id", "wait_ms", "agent_id"].includes(k)));
        const between = (v, lo, hi) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
        const duration = (max) => Number.isInteger(a.duration_ms) && between(a.duration_ms, 50, max);
        switch (a.action) {
            case "status":
                return !step && keys(["action_id"]);
            case "stop":
            case "respawn":
                return !step && keys();
            case "place":
                return (keys(["jump"]) &&
                    (a.jump === undefined || typeof a.jump === "boolean"));
            case "jump":
            case "mine":
            case "shoot":
                return keys();
            case "interact":
                if (keys())
                    return true;
                return (keys(["if_block", "if_entity", "if_open"]) &&
                    ((typeof a.if_block === "string" &&
                        /^minecraft:[a-z0-9_]{1,80}$/.test(a.if_block) &&
                        a.if_entity === undefined &&
                        (a.if_open === undefined || typeof a.if_open === "boolean")) ||
                        (typeof a.if_entity === "string" &&
                            /^[a-z0-9_]{1,80}$/.test(a.if_entity) &&
                            a.if_entity !== "player" &&
                            a.if_block === undefined &&
                            a.if_open === undefined)));
            case "attack":
                return (keys(["if_mob"]) &&
                    (a.if_mob === undefined ||
                        defensiveMobs.some((mob) => mob === a.if_mob)));
            case "block":
                return keys(["duration_ms"]) && duration(5000);
            case "turn":
                return (keys(["yaw", "pitch"]) &&
                    between(a.yaw, -180, 180) &&
                    between(a.pitch, -180, 180));
            case "move":
                return (keys(["forward", "strafe", "duration_ms", "gait"]) &&
                    duration(3000) &&
                    between(a.forward, -1, 1) &&
                    between(a.strafe, -1, 1) &&
                    ["walk", "sprint", "sneak"].includes(a.gait ?? ""));
            case "equip":
                return (keys(["slot", "hotbar_slot"]) &&
                    Number.isInteger(a.slot) &&
                    between(a.slot, 0, 35) &&
                    Number.isInteger(a.hotbar_slot) &&
                    between(a.hotbar_slot, 0, 8));
            case "use":
                return keys(["duration_ms"]) && duration(5000);
            case "wait":
                return (!step &&
                    keys(["duration_ms", "after"]) &&
                    duration(10000) &&
                    (a.after === undefined ||
                        (Number.isSafeInteger(a.after) && a.after >= 0)));
            case "craft":
                return keys(["recipe"]) && playerRecipes.some((r) => r === a.recipe);
            case "chat":
                return (!step &&
                    keys(["message"]) &&
                    typeof a.message === "string" &&
                    !!a.message.trim() &&
                    a.message.length <= 160 &&
                    !/^\s*\//.test(a.message) &&
                    !/[§\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(a.message));
            case "batch":
                return (!step &&
                    keys(["steps"]) &&
                    !!a.steps?.length &&
                    a.steps.length <= 6 &&
                    a.steps.every((s) => valid(s, true)));
            default:
                return false;
        }
    }
    return valid(input, false) ? undefined : denied;
}
