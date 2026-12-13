import { defensiveMobs } from "../../agent/protocol.js";
import { sprintFooting } from "./skills.js";
import type { Command, Frame } from "./transport.js";

const mobType = (type: string) =>
  defensiveMobs.find((mob) => type === mob || type === "minecraft:" + mob);

const sword =
  /^minecraft:(wooden|stone|iron|golden|diamond|netherite|copper)_sword$/;

// Check the forward bearing first only if the previous view missed eye level.
// Otherwise start behind the player, then cover the sides.
const sweep = [0, 180, 65, 65, 100, 65] as const;

// At 50° the outer row of the camera samples the third level tile
// on flat ground. At 45° it can skip that tile entirely.
const retreatPitch = 50;

// Check each diagonal if blocked and turn back toward the original group.
const retreatViews = [
  { nextYaw: -60, returnYaw: 180 },
  { nextYaw: 120, returnYaw: -120 },
  { nextYaw: undefined, returnYaw: 120 },
] as const;
type Retreat = {
  index: number;
  steps: number;
  rejected: boolean;
  inspected: boolean;
};

function nearbyThreats({ view }: Frame) {
  const aimed = view.crosshair_entity;
  const inReach =
    aimed?.in_reach && aimed.distance <= 3 ? mobType(aimed.type) : undefined;
  const visible = view.visible
    .filter(
      (e) => e.distance <= 4.5 && (mobType(e.type) || e.type === "creeper")
    )
    .sort((a, b) => a.distance - b.distance);
  const nearest = visible[0];
  const creeper = visible.find((e) => e.type === "creeper");
  return { inReach, nearest, creeper, visible };
}

export function hasNearbyThreat(frame: Frame) {
  const { inReach, nearest } = nearbyThreats(frame);
  return !!(inReach || nearest);
}

type Response = {
  positioning?: "flank" | "spread" | "cluster";
  skill:
    | "defend"
    | "counter"
    | "retreat_counter"
    | "ready_sword"
    | "face_threat"
    | "follow_threat"
    | "recover_view"
    | "brace"
    | "search_threat"
    | "check_position"
    | "reposition"
    | "turn_away"
    | "check_retreat"
    | "check_footing"
    | "retreat"
    | "look_back";
  command: Command;
};

/** Transient first-person reflexes. Never retain a target across observations. */
export class SelfDefense {
  private cursor?: number;
  private scanIndex: number = sweep.length;
  private searchYaw: number | undefined;
  private retreat: Retreat | undefined;
  private blocked = false;
  private escapes = 0;
  private turnFailed = false;
  private tracking = 0;
  private lastStrikeType: ReturnType<typeof mobType>;
  private checkedReach = false;
  private recoverView = false;
  private braced = false;
  private countered = false;
  private retreatCounterUsed = false;
  private positioning: "check" | "return" | "spent" | undefined;
  private reverseCheck = 180;
  private calmViews = 0;

  constructor(private readonly proactive = false) {}

  observe(frame: Frame) {
    const { view } = frame;
    if (view.health !== undefined && view.health > 6) {
      this.countered = false;
      this.retreatCounterUsed = false;
    }
    // Once we lose contact, drop the mob type. Only the first missing
    // view can justify a pitch correction, never a remembered attack.
    this.recoverView = false;
    if (this.lastStrikeType && !this.followUp(frame)) {
      this.recoverView =
        this.proactive &&
        this.tracking < 3 &&
        (view.health ?? 0) > 6 &&
        Math.abs(view.pitch) > 25;
      this.lastStrikeType = undefined;
    }
    // A threat on the inspected route supersedes the planned return turn.
    if (this.positioning === "check" || this.positioning === "return") {
      const { nearest, inReach } = nearbyThreats(frame);
      if (nearest || inReach) this.positioning = "spent";
    }
    // Turning away hides the threat. Only clear the episode after looking back.
    if (
      !this.retreat &&
      (this.blocked || this.escapes || this.positioning === "spent")
    ) {
      const { nearest, inReach } = nearbyThreats(frame);
      if (!nearest && !inReach) {
        this.blocked = false;
        this.escapes = 0;
        this.calmViews++;
      } else this.calmViews = 0;
    }
    // The initial inbox can contain old hits from before this run.
    const previous = this.cursor;
    this.cursor = view.cursor;
    this.searchYaw = undefined;
    if (previous === undefined) return;
    for (const e of view.events) {
      if (
        e.id <= previous ||
        e.kind !== "damage" ||
        e.amount <= 0 ||
        (e.cause !== "entityAttack" && e.cause !== "projectile")
      )
        continue;
      if (this.scanIndex === sweep.length)
        this.scanIndex = Math.abs(view.pitch) > 25 ? 0 : 1;
      this.calmViews = 0;
      // Look against the felt displacement once. Another hit may redirect
      // the next look, but cannot restart an active sweep or authorize a hit.
      if (e.push_yaw !== undefined)
        this.searchYaw = e.push_yaw > 0 ? e.push_yaw - 180 : e.push_yaw + 180;
    }
    if (this.calmViews >= 3) this.positioning = undefined;
  }

  // Knockback can carry a mob briefly past the ordinary 4.5 block
  // threshold. Only a current sighting may guide a look, never an attack.
  private followUp({ view }: Frame) {
    if (!this.lastStrikeType || this.tracking >= 3 || (view.health ?? 0) <= 6)
      return;
    return view.visible.find(
      (e) => mobType(e.type) === this.lastStrikeType && e.distance <= 6
    );
  }

  // A turn can chase the top of a knockback arc just as the mob lands.
  // If already aimed, spend at most one read per strike holding this view.
  recheckReach(frame: Frame) {
    const aimed = frame.view.crosshair_entity;
    if (
      !this.proactive ||
      this.checkedReach ||
      !this.lastStrikeType ||
      this.scanIndex !== sweep.length ||
      !aimed ||
      aimed.in_reach ||
      aimed.distance < 3 ||
      aimed.distance > 3.5 ||
      mobType(aimed.type) !== this.lastStrikeType
    )
      return false;
    const { nearest } = nearbyThreats(frame);
    if (
      !nearest ||
      mobType(nearest.type) !== this.lastStrikeType ||
      nearest.distance < 3 ||
      Math.abs(nearest.yaw) > 8 ||
      Math.abs(nearest.pitch ?? 90) > 12
    )
      return false;
    this.checkedReach = true;
    return true;
  }

  // Knockback can briefly invalidate an otherwise promising floor sample.
  // Only a later grounded view may authorize the move.
  awaitingLanding(frame: Frame) {
    const { view } = frame;
    return (
      (this.positioning === "check" ||
        (!!this.retreat && !this.retreat.rejected && this.retreat.steps < 2)) &&
      !this.turnFailed &&
      view.on_ground === false &&
      view.crosshair?.face === "Up" &&
      !view.crosshair_entity &&
      !nearbyThreats(frame).nearest
    );
  }

  next(
    frame: Frame,
    clearStep: boolean,
    ready = true,
    roomToReposition = true
  ): Response | undefined {
    const { view: v, inventory: i } = frame;
    const turn = (yaw: number, pitch: number): Command => ({
      tool: "look",
      args: { yaw, pitch: pitch - v.pitch },
    });
    const { inReach, nearest, creeper, visible } = nearbyThreats(frame);
    if (this.turnFailed) throw new Error("RETREAT_BLOCKED");
    // Inspect one exit, move only over a fully observed strip, then face the
    // group again. This never consumes an emergency escape or a counter.
    if (this.positioning === "check" || this.positioning === "return") {
      if (
        this.positioning === "check" &&
        clearStep &&
        sprintFooting(frame) &&
        v.crosshair?.face === "Up" &&
        !v.crosshair_entity &&
        !v.visible.some((e) => e.distance < 3.5 && Math.abs(e.yaw) < 25) &&
        !nearest
      )
        return {
          skill: "reposition",
          command: {
            tool: "move",
            // A lateral exit needs room to bring both sides back into view.
            args: {
              forward: 1,
              gait: "sprint",
              duration_ms: Math.abs(this.reverseCheck) === 90 ? 450 : 350,
            },
          },
        };
      return { skill: "look_back", command: turn(this.reverseCheck, 12) };
    }
    if (this.retreat) {
      const { index, steps, rejected } = this.retreat;
      const { nextYaw, returnYaw } = retreatViews[index]!;
      if (steps < 2 && !rejected && !nearest && !v.crosshair_entity) {
        // Native movement can level the camera. Recheck this route once
        // instead of mistaking a missing floor sample for a blocked path.
        if (steps && !this.retreat.inspected && v.pitch < 30)
          return { skill: "check_footing", command: turn(0, retreatPitch) };
        const wall =
          v.crosshair &&
          v.crosshair.face !== "Up" &&
          v.crosshair.distance < 3.5;
        if (clearStep && !wall) {
          const sprint = sprintFooting(frame);
          return {
            skill: "retreat",
            command: {
              tool: "move",
              args: {
                forward: 1,
                gait: sprint ? "sprint" : "sneak",
                duration_ms: sprint ? 350 : 450,
              },
            },
          };
        }
      }
      if (steps < 2 && nextYaw !== undefined)
        return { skill: "check_retreat", command: turn(nextYaw, retreatPitch) };
      return { skill: "look_back", command: turn(returnYaw, 12) };
    }
    const selected = i.slots.find((s) => s.slot === i.selected_slot);
    const bearings = visible.map((e) => e.yaw);
    const left = Math.min(...bearings),
      right = Math.max(...bearings);
    if (
      this.proactive &&
      roomToReposition &&
      !this.positioning &&
      !this.escapes &&
      !this.blocked &&
      !inReach &&
      !creeper &&
      (v.health ?? 0) >= 14 &&
      nearest
    ) {
      // A forward shove while a mob is close ahead suggests a possible
      // pincer. Inspect the wider side instead of backing into the shove.
      if (nearest.distance <= 3 && this.searchYaw === 180)
        return {
          skill: "check_position",
          positioning: "flank",
          command: turn(nearest.yaw > 0 ? -90 : 90, retreatPitch),
        };
      // After a hit, even a tightly grouped pair can close together.
      // Use the gap while both are out of reach, before they spread again.
      if (
        visible.length >= 2 &&
        nearest.distance >= 3 &&
        (right - left >= 20 ||
          (this.lastStrikeType !== undefined && nearest.distance >= 3.5))
      ) {
        const center = (left + right) / 2;
        return {
          skill: "check_position",
          positioning: right - left >= 20 ? "spread" : "cluster",
          command: turn(center > 0 ? center - 180 : center + 180, retreatPitch),
        };
      }
    }
    if (creeper || ((v.health ?? 20) <= 6 && (nearest || inReach))) {
      if (this.blocked) throw new Error("RETREAT_BLOCKED");
      const canCounter =
        !creeper &&
        ready &&
        selected &&
        selected.count > 0 &&
        sword.test(selected.type);
      // After both escapes, a lone pursuer can already be under the
      // crosshair. Allow one immediate response, never a turn or chase.
      if (this.escapes >= 2) {
        if (
          this.proactive &&
          !this.retreatCounterUsed &&
          canCounter &&
          inReach &&
          (v.health ?? 0) >= 4 &&
          v.on_ground === true &&
          nearest &&
          mobType(nearest.type) === inReach &&
          v.visible.filter(
            (e) => e.distance <= 6 && (mobType(e.type) || e.type === "creeper")
          ).length === 1
        )
          return {
            skill: "retreat_counter",
            command: { tool: "attack", args: { if_mob: inReach } },
          };
        throw new Error("RETREAT_STALLED");
      }
      // Never wait, equip, chase or retry a failed hit while at low health.
      // A first retreat can start during recovery, before the original
      // counter is available. Keep that opportunity for the first look back.
      if (
        canCounter &&
        inReach &&
        !this.countered &&
        (!this.escapes ||
          (this.proactive && (v.health ?? 0) >= 4 && v.on_ground === true))
      )
        return {
          skill: "counter",
          command: { tool: "attack", args: { if_mob: inReach } },
        };
      // The visible cone is narrower than a half-circle. Escape opposite
      // the middle of the group so neither flank leads us toward the other.
      const yaw = creeper?.yaw ?? (bearings.length ? (left + right) / 2 : 0);
      return {
        skill: "turn_away",
        command: turn(yaw > 0 ? yaw - 180 : yaw + 180, retreatPitch),
      };
    }
    if (inReach || nearest) {
      // A fresh push toward a distant mob can indicate pressure from
      // behind. Check that direction before spending a turn aiming far away.
      if (
        !inReach &&
        nearest &&
        nearest.distance > 3 &&
        this.searchYaw !== undefined &&
        Math.abs(this.searchYaw) >= 135 &&
        this.scanIndex < sweep.length
      )
        return { skill: "search_threat", command: turn(this.searchYaw, 28) };
      const available = i.slots.find((s) => s.count > 0 && sword.test(s.type));
      if (available && !sword.test(selected?.type ?? ""))
        return {
          skill: "ready_sword",
          command: { tool: "equip", args: { slot: available.slot } },
        };
      if (inReach)
        return {
          skill: "defend",
          command: { tool: "attack", args: { if_mob: inReach } },
        };
      // Bound attempts against an obstructed or stationary mob.
      if (nearest && this.tracking < 3) {
        if (v.shield_equipped && !this.braced && Math.abs(nearest.yaw) < 15)
          return {
            skill: "brace",
            command: { tool: "block", args: { duration_ms: 550 } },
          };
        return {
          skill: "face_threat",
          command: turn(
            nearest.yaw,
            nearest.pitch === undefined
              ? this.tracking % 2
                ? 28
                : 12
              : v.pitch + nearest.pitch
          ),
        };
      }
    } else {
      const sighting = this.followUp(frame);
      // A frontal hit can arrive as one mob disappears and another is
      // still visible. Prefer the live bearing only if the push agrees.
      const aligned =
        this.proactive &&
        sighting &&
        this.searchYaw !== undefined &&
        Math.abs(sighting.yaw - this.searchYaw) <= 30;
      if (sighting && (this.scanIndex === sweep.length || aligned))
        return {
          skill: "follow_threat",
          command: turn(
            sighting.yaw,
            sighting.pitch === undefined ? 12 : v.pitch + sighting.pitch
          ),
        };
      if (this.scanIndex < sweep.length)
        return {
          skill: "search_threat",
          command: turn(this.searchYaw ?? sweep[this.scanIndex]!, 28),
        };
      if (this.recoverView)
        return { skill: "recover_view", command: turn(0, 15) };
    }
    return undefined;
  }

  completed(skill: string, command?: Command) {
    this.recoverView = false;
    if (skill === "counter" || skill === "retreat_counter")
      this.countered = true;
    if (skill === "retreat_counter") this.retreatCounterUsed = true;
    if (skill === "defend" && command?.tool === "attack") {
      this.checkedReach = false;
      this.lastStrikeType = command.args.if_mob;
    } else if (skill !== "face_threat" && skill !== "follow_threat")
      this.lastStrikeType = undefined;
    this.tracking =
      skill === "face_threat" || skill === "follow_threat" || skill === "brace"
        ? this.tracking + 1
        : 0;
    this.braced = skill === "brace" || (this.braced && skill === "face_threat");
    if (skill === "search_threat") this.scanIndex++;
    if (
      [
        "defend",
        "counter",
        "retreat_counter",
        "face_threat",
        "follow_threat",
        "brace",
        "turn_away",
        "check_position",
        "look_back",
      ].includes(skill)
    )
      this.scanIndex = sweep.length;
    if (skill === "check_position") {
      this.positioning = "check";
      this.reverseCheck = command?.tool === "look" ? -command.args.yaw : 180;
      this.calmViews = 0;
    }
    if (skill === "reposition") {
      this.positioning = "return";
      this.reverseCheck = 180;
    }
    if (skill === "look_back" && this.positioning && !this.retreat)
      this.positioning = "spent";
    if (skill === "turn_away")
      this.retreat = { index: 0, steps: 0, rejected: false, inspected: false };
    if (this.retreat) {
      if (skill === "check_retreat") {
        this.retreat.index++;
        this.retreat.rejected = false;
      }
      if (skill === "retreat") this.retreat.steps++;
      if (skill === "check_footing") this.retreat.inspected = true;
      if (skill === "look_back") {
        this.blocked = this.retreat.steps === 0;
        this.escapes++;
        this.retreat = undefined;
      }
    }
  }

  failed(skill: string) {
    this.recoverView = false;
    this.lastStrikeType = undefined;
    if (skill === "reposition") this.positioning = "return";
    if (skill === "counter" || skill === "retreat_counter")
      this.countered = true;
    if (skill === "retreat_counter") this.retreatCounterUsed = true;
    if (skill === "retreat" && this.retreat) this.retreat.rejected = true;
    // A failed turn leaves the controller without a reliable relative heading.
    if (
      [
        "turn_away",
        "check_position",
        "check_retreat",
        "check_footing",
        "look_back",
      ].includes(skill)
    )
      this.turnFailed = true;
  }
}
