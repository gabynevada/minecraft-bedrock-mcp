import { passageTurn, sprintFooting } from "./footing.js";
import type { Memory } from "./memory.js";
import type { Plan, Skill } from "./skills.js";
import type { Command, Frame } from "./transport.js";

type Person = Frame["view"]["visible"][number] & { name: string };
export const playerNamePattern = /^[\p{L}\p{N} _-]{1,40}$/u;
const key = (s: string) => s.toLowerCase();
export function visiblePlayers(frame: Frame) {
  const visible = frame.view.visible.filter(
    (e): e is Person =>
      (e.type === "player" || e.type === "minecraft:player") &&
      !!e.name &&
      playerNamePattern.test(e.name) &&
      key(e.name) !== key(frame.view.name)
  );
  // A name tag is a visual cue only. Do not resolve ambiguous duplicates.
  return visible.filter(
    (e) =>
      visible.filter((other) => key(e.name) === key(other.name)).length === 1
  );
}

export type SocialState = {
  group?: string[];
  // A turn hint, never permission to move. Invalidated by movement or interruption.
  bearing?: { name: string; yaw: number; at: number };
  scans: number;
  stalled?: boolean;
  detour?: number;
};

function mentioned(intent: string, name: string) {
  // Valid player names cannot contain regex operators.
  return new RegExp(
    "(^|[^\\p{L}\\p{N}_-])" + name + "(?![\\p{L}\\p{N}_-])",
    "iu"
  ).test(intent);
}

const ask = "Can someone in my group call out?";
const reply = "I'm here. Look for me nearby.";
const turn = (yaw: number, pitch: number): Command => ({
  tool: "look",
  args: { yaw, pitch },
});

export function socialChoices(
  plan: Plan,
  frame: Frame,
  state: SocialState,
  answered: number,
  memory: Memory,
  now: number,
  canChat: boolean,
  clear: boolean,
  step: Command
): Record<string, Skill> {
  const { view } = frame;
  const offers: Record<string, Skill> = {};
  const people = visiblePlayers(frame);
  const named =
    plan.players ??
    [
      ...new Set(
        [...people.map((e) => e.name), ...memory.people.map((e) => e.name)]
          .filter((name) => mentioned(plan.intent!, name))
          .map(key)
      ),
    ].slice(0, 8);
  const roster = named.length ? named : state.group;
  const group = people
    .filter((e) =>
      roster ? roster.some((n) => key(n) === key(e.name)) : people.length >= 2
    )
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 8);
  const targets = group.map((e) => e.name).sort();
  if (group.length) {
    const yaw = group.reduce((sum, e) => sum + e.yaw, 0) / group.length;
    const far = group.every((e) => e.distance > 4);
    const blocked = view.visible.some(
      (e) => e.distance < 2.5 && Math.abs(e.yaw) < 25 && e.type !== "item"
    );
    // Keep companions near the top of the 50° vertical view while checking
    // footing. A fixed pitch misses lower landings and loses uphill players.
    const pitch = Math.max(
      0,
      Math.min(
        38,
        ...group.map((e) =>
          e.pitch === undefined ? 21 : view.pitch + e.pitch + 23.5
        )
      )
    );
    const align = passageTurn(view);
    const straighten =
      far &&
      align !== undefined &&
      Math.abs(align) >= 1 &&
      Math.abs(yaw - align) < 20;
    const aim =
      straighten ||
      Math.abs(yaw) > (align !== undefined ? 20 : 10) ||
      (far && Math.abs(view.pitch - pitch) > 3);
    const hurry =
      group.every((e) => e.distance > 9) &&
      sprintFooting(frame) &&
      !view.blocks.some(
        (b) => b.face !== "Up" && b.distance < 3.5 && Math.abs(b.yaw) < 30
      ) &&
      !view.visible.some((e) => e.distance < 4 && Math.abs(e.yaw) < 30);
    const movement: Command = hurry
      ? { tool: "move", args: { forward: 1, gait: "sprint", duration_ms: 350 } }
      : step;
    const approach = far && !aim && clear && !blocked;
    // A wait is useful near a companion. After waiting once at a blocked
    // approach, return control to the route inspection choices.
    if (!state.stalled || !far || aim || approach)
      offers["follow_group"] = {
        targets,
        description:
          "Stay with the visible group. " +
          (aim
            ? "Face them and check footing."
            : approach
              ? "Approach one short safe step."
              : "Hold position and keep watch."),
        command: aim
          ? turn(straighten ? align : yaw, pitch - view.pitch)
          : approach
            ? movement
            : { tool: "wait", args: { after: view.cursor, duration_ms: 400 } },
      };
    if (named.length === 1 && group.length === 1) {
      const person = group[0]!;
      offers["confirm_found"] = {
        targets,
        description:
          "Finish a one-time search for the named player in sight. Do not use for ongoing travel.",
        command: turn(person.yaw, 5 - view.pitch),
      };
      if (canChat)
        offers["announce_found"] = {
          targets,
          description:
            "Announce finding the named player in sight and finish a one-time search.",
          command: {
            tool: "chat",
            args: { message: "I found " + person.name + "!" },
          },
        };
    }
  }
  if (!roster || group.length < roster.length) {
    const hint = state.bearing;
    const yaw =
      hint &&
      now - hint.at < 5000 &&
      Math.abs(hint.yaw) >= 12 &&
      roster?.some((n) => key(n) === key(hint.name)) &&
      !group.some((e) => key(e.name) === key(hint.name))
        ? hint.yaw
        : 60;
    if (state.scans < 6) {
      offers["search_players"] = {
        description:
          "Search for a missing person. Check the last observed direction or sweep the next sector at eye level.",
        command: turn(yaw, 8 - view.pitch),
      };
    } else if (Math.abs(view.pitch - 45) > 2) {
      offers["check_route"] = {
        description:
          "Finished a local sweep. Inspect the ground before searching farther.",
        command: turn(0, 45 - view.pitch),
      };
    }
    if (canChat)
      offers["ask_group"] = {
        description: "Ask nearby companions to call out while searching.",
        command: { tool: "chat", args: { message: ask } },
      };
  }
  if (
    canChat &&
    view.events.some(
      (e) =>
        e.kind === "chat" &&
        e.id > answered &&
        e.message === ask &&
        (!roster || roster.some((n) => key(n) === key(e.from))) &&
        key(e.from) !== key(view.name)
    )
  )
    offers["signal_group"] = {
      description: "Reply to a companion calling for the group.",
      command: { tool: "chat", args: { message: reply } },
    };
  return offers;
}

/** Preserve orientation only across witnessed turns in this run. Old
 * sightings from the journal are never treated as a current direction. */
export function updateSearch(
  state: SocialState,
  skill: string,
  command: Command,
  before: Frame,
  targets: string[] | undefined,
  now: number,
  plan: Plan
) {
  if (skill === "inspect_left" || skill === "inspect_right")
    state.detour = skill === "inspect_left" ? -1 : 1;
  else delete state.detour;
  if (command.tool === "move" || skill === "open_door") delete state.stalled;
  if (skill === "follow_group" && command.tool === "wait" && targets?.length) {
    state.stalled = targets.every((name) =>
      before.view.visible.some((e) => e.name === name && e.distance > 4)
    );
  }
  if (skill === "follow_group" && targets) state.group ??= targets;
  if (skill === "search_players") {
    delete state.bearing;
    state.scans++;
    return;
  }
  if (command.tool === "move") {
    delete state.bearing;
    state.scans = 0;
    return;
  }
  const seen = visiblePlayers(before).find((e) =>
    plan.players
      ? plan.players.some((n) => key(n) === key(e.name))
      : mentioned(plan.intent!, e.name) || state.group?.includes(e.name)
  );
  if (seen) {
    state.scans = 0;
    state.bearing = { name: seen.name, yaw: seen.yaw, at: now };
  }
  if (command.tool === "look" && state.bearing)
    state.bearing.yaw =
      ((state.bearing.yaw - command.args.yaw + 540) % 360) - 180;
}
