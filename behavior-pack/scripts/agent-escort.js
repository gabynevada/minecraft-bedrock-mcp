import { system } from "@minecraft/server";
import { LookDuration } from "@minecraft/server-gametest";
import { GroundNavigator } from "./agent-navigation.js";
import { checkProtectionActive, escortDestination, recoverEscort, latestEventTick, imminentThreat, shieldReflex, lastSeenWard, } from "./agent-protection.js";
/** The controller renews this intent, while this tick-driven executor owns movement.
 * A receipt only acknowledges renewal; view reports actual locomotion results. */
export function startEscort(p, agent, owner, b) {
    checkProtectionActive(agent, owner, b.registration);
    const navigator = new GroundNavigator(p);
    const view = navigator.view;
    view.registration = b.registration;
    const eventBaseline = latestEventTick(agent, owner);
    const threatBaseline = imminentThreat(agent, owner);
    const renew = () => {
        checkProtectionActive(agent, owner, b.registration);
        view.expires_tick = system.currentTick + 80;
    };
    renew();
    shieldReflex(agent, owner, true);
    return {
        view,
        renew,
        cancel: (reason) => {
            navigator.stop("interrupted");
            view.reason = reason;
        },
        check: () => {
            checkProtectionActive(agent, owner, b.registration);
            const tick = system.currentTick;
            if (tick >= view.expires_tick) {
                navigator.stop("expired");
                view.reason = "INTENT_EXPIRED";
                return true;
            }
            if (latestEventTick(agent, owner) > eventBaseline ||
                (!threatBaseline && imminentThreat(agent, owner))) {
                navigator.stop("interrupted");
                view.reason = "COMBAT_INTERRUPTED";
                return true;
            }
            // The privileged recovery lookup is isolated from ordinary routing.
            let recoveryProblem;
            try {
                if (recoverEscort(agent, owner, b.registration, view))
                    navigator.reset();
            }
            catch (e) {
                if (!(e instanceof Error) || e.message !== "REJOIN_NO_SAFE_SPOT")
                    throw e;
                recoveryProblem = e.message;
            }
            const goal = escortDestination(agent, owner, b.registration);
            if (!goal) {
                navigator.wait(tick);
                view.reason = recoveryProblem ?? "CONTACT_LOST";
                return false;
            }
            const seen = lastSeenWard(agent, owner, b.registration);
            const tracking = seen.tracking;
            navigator.move(goal, tick, {
                distance: tracking
                    ? Math.min(8, Math.max(2, b.follow_distance ?? 3))
                    : 0.65,
                sprint: tracking,
            });
            // Native path steering can face sideways/down at a stair waypoint. Keep
            // perception directed at witnessed evidence, never hidden live motion.
            if (view.state === "routing" || view.state === "airborne")
                p.lookAtLocation(seen.head, LookDuration.Continuous);
            if (recoveryProblem)
                view.reason = recoveryProblem;
            return false;
        },
    };
}
