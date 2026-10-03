import { clearProtection, protectionAssignment } from "./agent-protection.js";
import { clearHunt, huntAssignment } from "./agent-hunt.js";
/** The character's current assignment, of whatever kind. */
export function assignmentFor(agent, owner) {
    return protectionAssignment(agent, owner) ?? huntAssignment(agent, owner);
}
/** Full strike authorization for a guarded action outside a native behavior. */
export function authorizeStrike(agent, owner, guard, target) {
    const assignment = assignmentFor(agent, owner);
    if (!assignment)
        throw new Error("DEFENSE_NOT_AUTHORIZED");
    assignment.authorizeStrike(guard, target);
}
export function trackAssignment(agent, owner, steer) {
    assignmentFor(agent, owner)?.track(steer);
}
/** Revoke any assignment; with owner, only that controller's. */
export function clearAssignment(agent, owner) {
    clearProtection(agent, owner);
    clearHunt(agent, owner);
}
