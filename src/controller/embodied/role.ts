import { hasNearbyThreat } from "./defense.js";
import type { Plan, Progress, Skill } from "./skills.js";
import { visibleHazard, visiblePlayers } from "./social.js";
import type { Frame } from "./transport.js";

type Offers = Record<string, Skill>;
type Strategy = "accompany" | "watch" | "travel" | "passage" | "recover";

// Keep the strategy, never a command. In particular a remembered player or
// landmark cannot supply a move, interaction target or current bearing.
export class Role {
  private strategy: Strategy | undefined;
  private reviewAt = 0;
  private reason = "start";
  private recoveries = 0;
  private requests = 0;
  private localActions = 0;
  private inspected = 0;
  private doorSteps = 0;
  private goalSince = 0;
  private baseline: ReturnType<Role["events"]> | undefined;
  private contacts: { name: string; distance: number; change: number }[] = [];
  private lost: string[] = [];

  constructor(private readonly plan: Plan) {}

  status() {
    return {
      strategy: this.strategy ?? "reassess",
      review_reason: this.reason,
      recoveries: this.recoveries,
      local_actions: this.localActions,
      ...(this.strategy && { strategy_started_at: this.goalSince }),
      contacts: this.contacts.map((e) => ({ ...e })),
      lost_contact: [...this.lost],
    };
  }

  observe(frame: Frame) {
    const current = visiblePlayers(frame).slice(0, 8);
    const previous = this.contacts;
    this.contacts = current.map(({ name, distance }) => {
      const last = previous.find((e) => e.name === name);
      return {
        name,
        distance,
        change: last ? Math.round(10 * (distance - last.distance)) / 10 : 0,
      };
    });
    this.lost = [...this.lost, ...previous.map((e) => e.name)]
      .filter((name) => !current.some((e) => e.name === name))
      .slice(-8);
  }

  invalidate(reason: string): undefined {
    this.strategy = undefined;
    this.reason = reason;
    this.inspected = 0;
    this.baseline = undefined;
    if (reason === "resume") {
      this.contacts = [];
      this.lost = [];
    }
  }

  private events(frame: Frame) {
    const v = frame.view;
    const roster = this.plan.players;
    const relevant = (name: string) =>
      !roster || roster.some((n) => n.toLowerCase() === name.toLowerCase());
    const people = visiblePlayers(frame).filter((e) => relevant(e.name));
    return {
      people: people
        .map((e) => e.name)
        .sort()
        .join("|"),
      near: people.some((e) => e.distance <= 4),
      hazard: visibleHazard(frame),
      door:
        v.crosshair?.open === false ||
        v.blocks.some((b) => b.open === false && b.distance < 3),
      health: v.health ?? 20,
      hungry: (v.hunger ?? 20) < 18,
      danger: hasNearbyThreat(frame),
      chat: v.events.reduce(
        (id, e) =>
          e.kind === "chat" && e.from !== v.name && relevant(e.from)
            ? Math.max(id, e.id)
            : id,
        0
      ),
      oak: v.blocks.some((b) => b.block === "minecraft:oak_log"),
    };
  }

  // Even a still-valid command can be the wrong decision after a new
  // request, loss of contact or injury during inference.
  changed(before: Frame, after: Frame) {
    const a = this.events(before),
      b = this.events(after);
    return (
      a.people !== b.people ||
      b.health < a.health ||
      a.hungry !== b.hungry ||
      b.chat > a.chat ||
      a.danger !== b.danger ||
      (!a.hazard && b.hazard)
    );
  }

  select(skill: string, frame: Frame, now: number, passage = false) {
    this.baseline = this.events(frame);
    this.goalSince = now;
    this.doorSteps = 0;
    this.reviewAt = now + 10000;
    this.inspected = 0;
    if (skill === "request_plan") {
      this.strategy = "recover";
      this.recoveries++;
      this.reason = "planner_requested";
      // After two retries, keep observing for a material change instead of
      // buying identical answers for the rest of the run.
      this.requests++;
      this.reviewAt =
        this.requests >= 3 ? Infinity : now + 5000 * this.requests;
      return;
    }
    this.requests = 0;
    if (["follow_group", "search_players", "check_route"].includes(skill))
      this.strategy = "accompany";
    else if (passage) this.strategy = "passage";
    else if (skill === "advance") this.strategy = "travel";
    else {
      this.strategy = "watch";
      if (skill !== "listen") this.reviewAt = now + 5000;
    }
  }

  performed(local: boolean, skill: string, success: boolean) {
    if (local) this.localActions++;
    if (skill === "open_door") this.doorSteps = 3;
    if (!success) {
      this.recoveries++;
      if (this.strategy !== "accompany" || skill !== "follow_group")
        this.invalidate("action_failed");
    }
  }

  // Re-evaluate on every fresh sample, including native waits that woke
  // early. A missing local option sends the current scene back to Jev.
  next(
    frame: Frame,
    p: Progress,
    offers: Offers,
    now: number
  ): string | undefined {
    if (!offers["listen"]) return; // committed construction, peek or sweep
    if (!hasNearbyThreat(frame)) {
      if (offers["eat"]) return "eat";
      if (offers["prepare_food"]) return "prepare_food";
    }
    const base = this.baseline;
    if (!base || !this.strategy) return;
    const event = this.events(frame);
    if (
      event.health < base.health ||
      event.danger !== base.danger ||
      event.hungry !== base.hungry
    )
      return this.invalidate("survival_changed");
    if (
      (!base.hazard && event.hazard && offers["warn_group"]) ||
      event.chat > base.chat ||
      (!base.oak &&
        event.oak &&
        (this.plan.allow_mining || this.plan.cooperate))
    )
      return this.invalidate("opportunity");
    if (
      (event.people !== base.people || event.near !== base.near) &&
      this.strategy !== "accompany"
    )
      return this.invalidate("contact_changed");
    if (this.strategy === "recover" && event.door !== base.door)
      return this.invalidate("route_changed");
    if (now >= this.reviewAt) return this.invalidate("periodic");
    if (this.strategy === "recover" || this.strategy === "watch")
      return "listen";
    if (event.danger) return this.invalidate("danger");
    if (p.social.detour && offers["detour"]) return "detour";
    if (offers["return_route"]) return "return_route";

    // Only door-specific choices can continue locally. Never transfer
    // intent to a switch, container or entity after a turn.
    const follow = offers["follow_group"];
    const blocked =
      p.social.stalled || (follow?.command.tool === "wait" && !event.near);
    // After the first search turn an incidental doorway is no longer
    // evidence of how the companion left the field of view.
    const lost = !follow && p.social.scans === 0 && !!base.people;
    if (
      this.doorSteps < 3 &&
      (this.strategy === "passage" ||
        (this.strategy === "accompany" && (blocked || lost)))
    ) {
      for (const id of ["free_hand", "aim_interaction", "open_door"]) {
        const offer = offers[id];
        if (!offer?.passage) continue;
        if (
          offer.command.tool === "look" &&
          Math.abs(offer.command.args.yaw) > 15
        )
          continue;
        this.doorSteps++;
        return id;
      }
    }
    if (this.strategy === "travel") {
      if (offers["advance"] && !p.social.stalled) return "advance";
      return this.invalidate("route_blocked");
    }
    if (this.strategy === "passage") return this.invalidate("passage_checked");
    if (p.social.stalled && !p.social.detour && this.inspected < 2) {
      const side = this.inspected === 0 ? "inspect_left" : "inspect_right";
      if (offers[side]) {
        this.inspected++;
        return side;
      }
    }
    if (p.social.stalled && !follow) return this.invalidate("route_blocked");
    if (follow) return "follow_group";
    if (offers["search_players"]) return "search_players";
    if (offers["check_route"]) return "check_route";
    return this.invalidate("search_exhausted");
  }
}
