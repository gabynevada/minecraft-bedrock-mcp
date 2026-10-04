import { FairTickBudget } from "./agent-work-budget.js";
import { direction, safeMove } from "./agent-observation.js";
// At most two endpoint searches / six native path requests per world tick.
const planningBudget = new FairTickBudget(2);
export const apart = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
export const hazardous = (type) => /lava|magma|fire|cactus|campfire|sweet_berry_bush|powder_snow|wither_rose/.test(type);
const finite = (p) => [p.x, p.y, p.z].every(Number.isFinite);
const cell = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
/** Loaded dry standing space. Partial-height blocks are left to native physics. */
export function standingSpace(p, at) {
    try {
        const feet = p.dimension.getBlock(at);
        const head = p.dimension.getBlock({ ...at, y: at.y + 1 });
        const floor = p.dimension.getBlock({ ...at, y: at.y - 0.1 });
        return (!!feet &&
            !!head &&
            !!floor &&
            [feet, head, floor].every((b) => !b.isLiquid && !hazardous(b.typeId)) &&
            (feet.isAir || /stairs|slab|door/.test(feet.typeId)) &&
            (head.isAir || /door/.test(head.typeId)) &&
            (floor.isSolid || /stairs|slab/.test(floor.typeId)));
    }
    catch {
        return false;
    }
}
/** A renewable caller owns this navigator. It never creates its own tick loop. */
export class GroundNavigator {
    constructor(p) {
        this.p = p;
        this.view = {
            state: "idle",
            replans: 0,
            failed_plans: 0,
            stalled_ticks: 0,
            useful_distance: 0,
            recovery_attempts: 0,
            teleports: 0,
        };
        this.planned = -Infinity;
        this.visited = new Set();
        this.attempts = new Set();
        this.holding = false;
        this.sprinting = false;
    }
    stop(state = "idle") {
        planningBudget.cancel(this);
        try {
            if (this.p.isValid)
                this.p.stopMoving();
        }
        catch {
            // Entity invalidation during cancellation must not interrupt other agents.
        }
        this.sprint(false);
        this.route = undefined;
        this.view.state = state;
    }
    reset() {
        this.stop();
        this.progressAt = undefined;
        this.previous = undefined;
        this.usefulAnchor = undefined;
        this.progressGoal = undefined;
        this.visited.clear();
        this.attempts.clear();
        this.holding = false;
        this.view.stalled_ticks = 0;
        this.view.recovery_attempts = 0;
        delete this.view.reason;
    }
    wait(tick) {
        this.stop("searching");
        this.progressAt = tick;
        this.lastTick = tick;
        this.view.stalled_ticks = 0;
    }
    sprint(on) {
        if (on === this.sprinting)
            return;
        try {
            this.p.isSprinting = on;
        }
        catch {
            /* Unsupported native builds walk. */
        }
        this.sprinting = on;
    }
    move(goal, tick, options) {
        if (!finite(goal))
            throw new Error("INVALID_NAVIGATION_TARGET");
        const p = this.p, at = { ...p.location };
        const dt = this.lastTick === undefined ? 1 : Math.max(1, tick - this.lastTick);
        this.lastTick = tick;
        this.progressAt ?? (this.progressAt = tick);
        this.view.target = { ...goal };
        this.view.remaining_distance = apart(at, goal);
        if (p.isInWater === true) {
            this.stop("blocked");
            this.view.reason = "UNSUPPORTED_WATER";
            this.view.stalled_ticks = tick - this.progressAt;
            return false;
        }
        if (p.isOnGround === false) {
            // Do not cancel a native jump midway up a stair or count knockback as stuck.
            this.progressAt += dt;
            this.view.state = "airborne";
            return false;
        }
        const d = this.view.remaining_distance;
        const arrived = Math.abs(at.y - goal.y) <= 1 && d <= options.distance;
        if (arrived ||
            (this.holding &&
                Math.abs(at.y - goal.y) <= 1 &&
                d <= options.distance + 0.75)) {
            if (!this.holding)
                this.stop("holding");
            this.holding = true;
            this.progressAt = tick;
            this.view.stalled_ticks = 0;
            this.view.state = "holding";
            return true;
        }
        this.holding = false;
        if (!this.progressGoal || apart(this.progressGoal, goal) > 4) {
            // A walking ward can double back through previously traversed terrain.
            // Forget loop cells when the destination materially changes, but never
            // reset the failure deadline merely because the ward kept moving.
            this.progressGoal = { ...goal };
            this.visited.clear();
            this.visited.add(cell(at));
        }
        if (this.previous) {
            const moved = apart(at, this.previous);
            const key = cell(at);
            // New traversed cells count even on a detour away from the target; repeatedly
            // shuffling between the same cells does not restart the failure deadline.
            if (!this.visited.has(key) && moved > 0.01) {
                this.progressAt = tick;
                this.view.useful_distance += apart(at, this.usefulAnchor ?? this.previous);
                this.usefulAnchor = at;
                this.view.recovery_attempts = 0;
                this.attempts.clear();
                this.visited.add(key);
                if (this.visited.size > 128)
                    this.visited.delete(this.visited.values().next().value);
            }
        }
        else {
            this.visited.add(cell(at));
            this.usefulAnchor = at;
        }
        this.previous = at;
        this.view.stalled_ticks = tick - this.progressAt;
        delete this.view.reason;
        this.sprint(!!options.sprint && d > options.distance + 2);
        // Direct checked movement is independent of head-turn settling. A blocked
        // forward step goes to navigation, never an endless right/left shuffle.
        const dx = goal.x - at.x, dz = goal.z - at.z;
        const len = Math.hypot(dx, dz) || 1;
        const facing = direction(p.getRotation().y);
        const forward = (dx * facing.x + dz * facing.z) / len;
        const strafe = (dx * facing.z - dz * facing.x) / len;
        if (!this.route &&
            Math.abs(at.y - goal.y) < 0.6 &&
            safeMove(p, forward, strafe)) {
            const next = {
                x: at.x + (dx / len) * 0.8,
                y: at.y,
                z: at.z + (dz / len) * 0.8,
            };
            options.check?.(next);
            p.lookAtLocation({ ...goal, y: goal.y + 1.6 });
            // lookAtLocation may update facing synchronously or on the next tick.
            const now = direction(p.getRotation().y);
            p.moveRelative((dx * now.z - dz * now.x) / len, (dx * now.x + dz * now.z) / len, 1);
            this.view.state = "walking";
            if (this.view.stalled_ticks < 30) {
                planningBudget.cancel(this);
                return false;
            }
            p.stopMoving();
        }
        if (this.route) {
            while (this.route.path.length && apart(at, this.route.path[0]) < 1.1)
                this.route.path.shift();
            for (const next of this.route.path.slice(0, 2)) {
                options.check?.(next);
                if (!standingSpace(p, next)) {
                    this.stop("blocked");
                    this.view.reason = "UNSAFE_ROUTE";
                    break;
                }
            }
        }
        const reroute = !this.route ||
            apart(at, this.route.endpoint) < 1.2 ||
            (apart(this.route.goal, goal) > 3 && tick - this.planned >= 20) ||
            (this.view.stalled_ticks >= 30 && tick - this.planned >= 20);
        if (reroute && tick - this.planned >= 10) {
            if (!planningBudget.take(this, tick)) {
                // Waiting for world capacity is not a failed route or lack of progress.
                this.progressAt += dt;
                this.view.stalled_ticks = Math.max(0, tick - this.progressAt);
                if (!this.route) {
                    p.stopMoving();
                    this.view.state = "searching";
                    this.view.reason = "NAVIGATION_BUDGET";
                }
                return false;
            }
            this.planned = tick;
            const endpoints = this.endpoints(goal, this.view.stalled_ticks >= 30);
            this.view.recovery_attempts = this.attempts.size;
            if (!endpoints.length)
                this.view.failed_plans++;
            let accepted = false;
            for (const endpoint of endpoints.slice(0, 3)) {
                options.check?.(endpoint);
                this.attempts.add(cell(endpoint));
                this.view.recovery_attempts = this.attempts.size;
                const nav = p.navigateToLocation(endpoint, 1);
                this.view.replans++;
                const path = nav.getPath().filter(finite);
                if (!(nav.isFullPath || path.length >= 2)) {
                    this.view.failed_plans++;
                    p.stopMoving();
                    continue;
                }
                const next = path.filter((pt) => apart(pt, at) >= 1.1).slice(0, 2);
                if (next.some((pt) => !standingSpace(p, pt))) {
                    this.view.failed_plans++;
                    p.stopMoving();
                    continue;
                }
                for (const pt of next)
                    options.check?.(pt);
                this.route = {
                    goal: { ...goal },
                    endpoint: path[path.length - 1] ?? endpoint,
                    path,
                };
                this.view.full_path = nav.isFullPath;
                this.view.state = "routing";
                accepted = true;
                break;
            }
            if (!accepted) {
                this.stop("blocked");
                this.view.reason = "NO_SAFE_PATH";
            }
        }
        if (this.view.stalled_ticks >= 120) {
            this.stop("blocked");
            this.view.reason = "NAVIGATION_STUCK";
        }
        else if (this.route)
            this.view.state = "routing";
        return false;
    }
    endpoints(goal, recovering) {
        const at = this.p.location, length = apart(at, goal), f = Math.min(1, 10 / length);
        const base = {
            x: at.x + (goal.x - at.x) * f,
            y: at.y + (goal.y - at.y) * f,
            z: at.z + (goal.z - at.z) * f,
        };
        const angle = Math.atan2(goal.z - at.z, goal.x - at.x);
        const candidates = [base];
        // Different nearby standing endpoints let the native planner detour when
        // the interpolated leg is inside a wall. All probes are bounded and loaded.
        for (const turn of [Math.PI / 2, -Math.PI / 2, Math.PI])
            candidates.push({
                x: at.x + Math.cos(angle + turn) * 4,
                y: at.y,
                z: at.z + Math.sin(angle + turn) * 4,
            });
        const result = [];
        for (const c of candidates) {
            let found = false;
            for (const dy of [0, 1, -1, 2, -2, 3, -3]) {
                const p = {
                    x: Math.floor(c.x) + 0.5,
                    y: Math.floor(c.y) + dy,
                    z: Math.floor(c.z) + 0.5,
                };
                if (standingSpace(this.p, p)) {
                    result.push(p);
                    found = true;
                    break;
                }
            }
            if (!found)
                this.attempts.add(cell(c));
        }
        if (recovering)
            result.sort((a, b) => Number(this.attempts.has(cell(a))) -
                Number(this.attempts.has(cell(b))));
        return result;
    }
}
