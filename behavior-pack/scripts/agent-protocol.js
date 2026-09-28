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
