/**
 * What the TypeScript controller of `embodied_agent` makes of the requests of `embodied.ts`, in the
 * words of `embodied.blood`. It uses nothing of Bun, so that Node can measure which branches it
 * reaches. `embodied.ts` bundles it, because whole runs need a clock and a disk of their own.
 */
import { hasNewerCase } from "./steady.js";
import {
  type Decision,
  type DecisionProvider,
} from "../../src/controller/jev.js";
import {
  hasNearbyThreat,
  SelfDefense,
} from "../../src/controller/embodied/defense.js";
import { EmbodiedAgentController } from "../../src/controller/embodied/controller.js";
import {
  emptyMemory,
  hostedMemory,
  type Memory,
  record,
  remember,
} from "../../src/controller/embodied/memory.js";
import { RunPause } from "../../src/controller/embodied/pause.js";
import { Role } from "../../src/controller/embodied/role.js";
import {
  achieved,
  choices,
  clearStep,
  embodiedPlan,
  freshProgress,
  immediateGoal,
  noteOutcome,
  objectives,
  type Progress,
  type Skill,
  verified,
} from "../../src/controller/embodied/skills.js";
import {
  playerNamePattern,
  type SocialState,
  updateSearch,
  visiblePlayers,
} from "../../src/controller/embodied/social.js";
import {
  type Command,
  type Frame,
  PlayerToolTransport,
} from "../../src/controller/embodied/transport.js";
import {
  sameView,
  usablePicture,
  visionReason,
} from "../../src/controller/embodied/vision.js";
import { EmbodiedAgentTool } from "../../src/tools/core/embodied-agent.js";
import { VirtualClock } from "./embodied-clock.js";
import { disk } from "./embodied-files.js";
import { Luck, PICTURES, type Scene, spoil, World } from "./embodied-world.js";

type Json = Record<string, unknown>;
const text = (value: unknown): string => JSON.stringify(value) ?? "null";
const crash = (error: unknown): string => {
  const reason = error instanceof Error ? error.message : "";
  return text({ fault: /^[A-Z_]{1,64}$/.test(reason) ? reason : "" });
};

/** What a request leads to, and what Blood is asked instead if that takes more than the request. */
export interface Said {
  answer: string;
  asked?: string[];
}

/** A frame through the transport, as every one comes in. */
async function frameOf(data: unknown): Promise<Frame> {
  const transport = new PlayerToolTransport(() =>
    Promise.resolve({ success: true, data })
  );
  return transport.observe(new AbortController().signal);
}

function atTime<T>(now: number, work: () => T): T {
  const real = Date.now;
  Date.now = () => now;
  try {
    return work();
  } finally {
    Date.now = real;
  }
}

/** Progress as JSON carries it: without its map and its set. */
export interface PackedProgress extends Omit<
  Progress,
  "failures" | "checkedSides"
> {
  failures: [string, number][];
  checkedSides: string[];
}
export function unpack(p: PackedProgress): Progress {
  return {
    ...freshProgress(),
    ...p,
    failures: new Map(p.failures),
    checkedSides: new Set(p.checkedSides),
  };
}
export function pack(p: Progress): PackedProgress {
  return {
    ...p,
    failures: [...p.failures],
    checkedSides: [...p.checkedSides].sort(),
  };
}
function shownSocial(s: SocialState): unknown {
  return [
    s.group ?? null,
    s.bearing ? [s.bearing.name, s.bearing.yaw, s.bearing.at] : null,
    s.scans,
    s.idle ? [s.idle.since, s.idle.side] : null,
    !!s.inspectedFooting,
    !!s.stalled,
    s.detour ?? 0,
    s.returnYaw ?? null,
  ];
}
function shownProgress(p: Progress): unknown {
  return [
    p.building,
    p.lastChat,
    p.answered,
    p.lastWarning,
    p.failed,
    [...p.failures].sort(([a], [b]) => (a < b ? -1 : 1)),
    p.retryAfterAlternative ?? "",
    p.scans,
    p.peek ? [p.peek.returnYaw, p.peek.attempted] : null,
    p.sweep ? [p.sweep.yaw, p.sweep.next] : null,
    [...p.checkedSides].sort(),
  ];
}

/** Everything that rests on one view: `plan, view, progress, memory, now, room`. */
async function scene(args: string[]): Promise<string> {
  const plan = embodiedPlan.parse(JSON.parse(args[0]!));
  const frame = await frameOf(JSON.parse(args[1]!));
  const p = unpack(JSON.parse(args[2]!) as PackedProgress);
  const memory = JSON.parse(args[3]!) as Memory;
  const out: unknown[] = [
    visiblePlayers(frame).map((e) => e.name),
    hasNearbyThreat(frame),
    clearStep(frame),
    achieved(plan, frame, p),
  ];
  try {
    const offers = choices(
      plan,
      frame,
      p,
      memory,
      Number(args[4]),
      args[5] === "true"
    );
    out.push(
      Object.entries(offers).map(([id, s]) => [
        id,
        immediateGoal(id),
        s.description,
        s.command,
        s.targets ?? null,
        s.passage ?? null,
      ]),
      objectives(plan, frame, p, offers),
      visionReason(frame, offers, !!p.social.stalled) ?? ""
    );
  } catch {
    out.push("crash");
  }
  return text(out);
}

/** One step of a story, for the parts that keep a state from look to look. */
export type Beat =
  | { do: "observe"; view: Json }
  | {
      do: "next";
      view: Json;
      ready?: boolean;
      room?: boolean;
      /** Offers to leave out, or all there are. */
      offers?: string[];
      given?: Record<string, Skill>;
      social?: SocialState;
      now?: number;
      plan?: Json;
    }
  | { do: "completed"; skill: string; command?: Command }
  | { do: "failed"; skill: string }
  | { do: "recheck" | "landing"; view: Json }
  | { do: "changed"; before: Json; after: Json }
  | {
      do: "select";
      skill: string;
      view: Json;
      now: number;
      passage?: boolean;
    }
  | { do: "performed"; local: boolean; skill: string; success: boolean }
  | { do: "invalidate"; reason: string };

/** Self-defense over a while: `proactive, beats`. */
async function defense(args: string[]): Promise<string> {
  const d = new SelfDefense(args[0] === "true");
  const out: unknown[] = [];
  for (const b of JSON.parse(args[1]!) as Beat[]) {
    if (b.do === "observe") d.observe(await frameOf(b.view));
    else if (b.do === "next") {
      const frame = await frameOf(b.view);
      try {
        const r = d.next(frame, clearStep(frame), b.ready, b.room);
        out.push(r ? [r.skill, r.positioning ?? "", r.command] : null);
      } catch (error) {
        out.push((error as Error).message);
      }
    } else if (b.do === "completed") d.completed(b.skill, b.command);
    else if (b.do === "failed") d.failed(b.skill);
    else if (b.do === "recheck")
      out.push(d.recheckReach(await frameOf(b.view)));
    else if (b.do === "landing")
      out.push(d.awaitingLanding(await frameOf(b.view)));
  }
  return text(out);
}

/** A role over a while: `plan, beats`. The offers come from `choices` for the same view. */
async function role(args: string[]): Promise<string> {
  const plan = embodiedPlan.parse(JSON.parse(args[0]!));
  const r = new Role(plan);
  const out: unknown[] = [];
  for (const b of JSON.parse(args[1]!) as Beat[]) {
    if (b.do === "observe") r.observe(await frameOf(b.view));
    else if (b.do === "changed")
      out.push(r.changed(await frameOf(b.before), await frameOf(b.after)));
    else if (b.do === "select")
      r.select(b.skill, await frameOf(b.view), b.now, b.passage);
    else if (b.do === "performed") r.performed(b.local, b.skill, b.success);
    else if (b.do === "invalidate") r.invalidate(b.reason);
    else if (b.do === "next") {
      const frame = await frameOf(b.view);
      const p = { ...freshProgress(), social: b.social ?? { scans: 0 } };
      let all = b.given;
      try {
        all ??= choices(plan, frame, p, emptyMemory(), b.now ?? 0);
      } catch {
        out.push("crash");
        continue;
      }
      const offers = Object.fromEntries(
        Object.entries(all).filter(([id]) => !b.offers?.includes(id))
      );
      out.push(r.next(frame, p, offers, b.now ?? 0) ?? "");
    }
    out.push(r.status());
  }
  return text(out);
}

/** What a skill leaves behind: `plan, view, view after, state, skill, command, now, success, targets`. */
async function outcome(args: string[]): Promise<string> {
  const plan = embodiedPlan.parse(JSON.parse(args[0]!));
  const before = await frameOf(JSON.parse(args[1]!));
  const after = await frameOf(JSON.parse(args[2]!));
  const p = unpack(JSON.parse(args[3]!) as PackedProgress);
  const command = JSON.parse(args[5]!) as Command;
  const targets = args[8] ? (JSON.parse(args[8]) as string[]) : undefined;
  const count = noteOutcome(p, args[4]!, args[7] === "true");
  if (plan.intent)
    updateSearch(
      p.social,
      args[4]!,
      command,
      before,
      targets,
      Number(args[6]),
      plan
    );
  return text([
    count,
    verified(command, before, after),
    sameView(before, after),
    shownProgress(p),
    shownSocial(p.social),
  ]);
}

/** A memory over a while: `file or empty, steps`. */
async function memory(args: string[]): Promise<string> {
  let m = emptyMemory();
  if (args[0]) {
    const file = args[0];
    disk.files = {
      read: () => Promise.resolve(file),
      write: () => Promise.resolve(),
    };
    try {
      m = await hostedMemory("/nowhere", "x").load();
    } catch (error) {
      return crash(error);
    }
  }
  for (const step of JSON.parse(args[1]!) as (
    | { now: number; view: Json }
    | { now: number; skill: string; result: "completed" | "failed" | "unknown" }
  )[]) {
    if ("view" in step) remember(m, await frameOf(step.view), step.now);
    else atTime(step.now, () => record(m, step.skill, step.result));
  }
  let saved = "";
  disk.files = {
    read: () => Promise.resolve(""),
    write: (data) => {
      saved = data;
      return Promise.resolve();
    },
  };
  await hostedMemory("/nowhere", "x")
    .save(m)
    .catch(() => (saved = "crash"));
  await hostedMemory("/nowhere", "x").remove();
  return text([m, { ...m, conversations: [] }, saved]);
}

/** The answer of a player tool, through the transport: `result, command or empty`. */
async function reply(args: string[]): Promise<string> {
  const result = JSON.parse(args[0]!) as Json;
  const transport = new PlayerToolTransport(() =>
    Promise.resolve(result as never)
  );
  const signal = new AbortController().signal;
  if (args[1] === "glance")
    try {
      const g = await transport.glance(signal);
      return text([g.frame, g.png && usablePicture(g.png) ? g.png : ""]);
    } catch {
      return "null";
    }
  try {
    if (!args[1]) return text(await transport.observe(signal));
    let seen: unknown = null;
    const receipt = await transport.act(
      JSON.parse(args[1]) as Command,
      (frame, after = 0) => (seen = [frame, after])
    );
    return text([receipt, seen]);
  } catch (error) {
    return crash(error);
  }
}

const tool = new EmbodiedAgentTool({
  execute: () => Promise.resolve({ success: true }),
});
/** The arguments of the tool, or null if it refuses them. */
function request(args: string[]): string {
  const read = tool.nativeInputSchema.safeParse(JSON.parse(args[0]!));
  if (!read.success) return "null";
  const input = read.data as Json;
  return text([
    input["action"],
    input["agent_id"] ?? "",
    input["name"] ?? "",
    input["request_id"] ?? "",
    input["plan"] ?? null,
  ]);
}

/** A pause gate under calls in some order: one letter for each. */
async function pauses(args: string[]): Promise<string> {
  const gate = new RunPause();
  const out: unknown[] = [];
  const asked: { over: boolean }[] = [];
  let parked: { over: boolean } | undefined;
  const stop = new AbortController();
  let isOver = false;
  for (const letter of args[0]!) {
    if (letter === "p") {
      const one = { over: false };
      asked.push(one);
      void gate.pause().then(() => (one.over = true));
    } else if (letter === "r") gate.resume();
    else if (letter === "w" && (!parked || parked.over)) {
      const one = { over: false };
      parked = one;
      void gate.wait(stop.signal).then(() => (one.over = true));
    } else if (letter === "s") stop.abort();
    else if (letter === "f") {
      gate.finish();
      isOver = true;
    }
    for (let i = 0; i < 12; i++) await Promise.resolve();
    out.push([
      gate.requested,
      // The signal of a run that is over means nothing any more.
      !isOver && gate.signal.aborted,
      asked.map((a) => a.over),
      parked?.over ?? true,
    ]);
  }
  return text(out);
}

// ── Whole runs ─────────────────────────────────────────────────────────────

/** What a run is up against. Without a script everything comes from a small world. */
export interface RunScript {
  seed: number;
  scene: Scene;
  plan: Json;
  /** The file at the start, or nothing for none. `!` stands for one that cannot be read. */
  file?: string;
  hasStore: boolean;
  canGlance: boolean;
  /** Whether anyone can pause it. */
  hasGate?: boolean;
  /** Whether everything stays as it is until the player does something. */
  isStill?: boolean;
  /** When others stop, pause and resume the run. */
  calls: { at: number; what: "stop" | "pause" | "resume" }[];
  /** How slow things are, and how often they fail. */
  look: [number, number];
  think: [number, number];
  spoils: number;
  refuses: number;
  /** Answers from a recorded test, instead of the world. */
  script?: { looks: Json[]; acts: Json[]; answers: Json[] };
}

export interface Reaction {
  /** Milliseconds until it comes, and for a question also until it is sent. */
  after: number;
  sent?: number;
  body: unknown;
}

const REFUSALS = [
  "JEV_STALE",
  "JEV_SUPERSEDED",
  "JEV_CAPACITY",
  "JEV_RATE_LIMITED",
  "JEV_OVERLOADED",
  "JEV_TIMEOUT",
  "JEV_TRANSPORT_ERROR",
  "JEV_AUTH_ERROR",
  "JEV_REQUEST_REJECTED",
  "DECISION_INPUT_TOO_LARGE",
  "JEV_INVALID_RESPONSE",
  "something else",
];
/** What a scripted service likes to choose, so that runs get somewhere. */
const LIKED =
  /^(?!scan|inspect|listen|request_plan|jump|ask_group|sweep|request_oak)/;

class Player {
  readonly log: unknown[] = [];
  readonly reactions = {
    looks: [] as Reaction[],
    glances: [] as Reaction[],
    answers: [] as Reaction[],
    acts: [] as Reaction[],
    saves: [] as Reaction[],
  };
  private readonly world: World;
  private readonly l: Luck;
  private still: Json | undefined;
  controller: EmbodiedAgentController | undefined;

  constructor(
    private readonly s: RunScript,
    private readonly clock: VirtualClock
  ) {
    this.l = new Luck(s.seed);
    this.world = new World(this.l, s.scene);
  }

  note(what: string, ...more: unknown[]): void {
    this.log.push([
      what,
      this.clock.now,
      ...more,
      this.controller?.progress ?? null,
    ]);
  }

  /** Answers after a while, unless the signal comes first. */
  private later<T>(
    list: Reaction[],
    reaction: Reaction,
    end: () => T,
    signal?: AbortSignal
  ): Promise<T> {
    list.push(reaction);
    return new Promise((resolve, reject) => {
      const timer = this.clock.after(reaction.after, () => {
        signal?.removeEventListener("abort", stop);
        try {
          resolve(end());
        } catch (error) {
          reject(error as Error);
        }
      });
      const stop = () => {
        this.clock.drop(timer);
        reject(new Error("ABORTED"));
      };
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    });
  }

  /** How long something takes. A share of the times it is too long. */
  private span(share: number, [lo, hi]: [number, number]): number {
    return this.l.chance(share) ? this.l.span(900, 1700) : this.l.span(lo, hi);
  }

  private view(): Json {
    const { l, s } = this;
    const script = s.script?.looks;
    this.still = s.isStill ? (this.still ?? this.world.look()) : undefined;
    const data = script
      ? script.length > 1
        ? script.shift()
        : script[0]
      : (this.still ?? this.world.look());
    // The pitch can settle by a fraction of a degree while nothing else moves.
    if (
      this.still &&
      l.chance(0.3) &&
      Math.abs(this.still["pitch"] as number) < 80
    )
      this.still = {
        ...this.still,
        pitch: (this.still["pitch"] as number) + l.pick([0.25, -0.25, 0.28125]),
      };
    return (l.chance(s.spoils) ? spoil(l, data) : data) as Json;
  }

  readonly invoke = (
    name: string,
    args: Json,
    signal?: AbortSignal
  ): Promise<never> => {
    const { l, s } = this;
    if (name === "observe") {
      const isGlance = args["image"] === true;
      this.note(isGlance ? "glance" : "look");
      const body: Json = l.chance(s.spoils)
        ? l.pick([
            { success: false, message: "DEAD" },
            { success: false, message: "NO_TARGET" },
            { success: false, message: "OTHER" },
            { success: false, outcome: "unknown" },
          ])
        : { success: true, data: this.view() };
      if (isGlance) {
        body["images"] = l.chance(0.8)
          ? [
              {
                mimeType: "image/png",
                data: l.pick([PICTURES[0]!, ...PICTURES]),
              },
            ]
          : l.pick([[], [{ mimeType: "image/jpeg", data: PICTURES[0] }]]);
        return this.later(
          this.reactions.glances,
          { after: l.span(40, l.pick([200, 200, 900])), body },
          () => body as never,
          signal
        );
      }
      return this.later(
        this.reactions.looks,
        {
          after: this.span(0.03, s.look),
          body,
        },
        () => body as never,
        signal
      );
    }
    const { request_id, ...rest } = args;
    if (typeof request_id !== "string") throw new Error("no request id");
    this.note("act", name, rest);
    this.still = undefined;
    const script = s.script?.acts;
    const body = (
      script
        ? ((script.length > 1 ? script.shift() : script[0]) ?? {
            success: false,
            outcome: "unknown",
          })
        : this.world.act(name, args)
    ) as Json;
    const wait =
      name === "wait" ? l.whole(10, args["duration_ms"] as number) : 0;
    return this.later(
      this.reactions.acts,
      { after: wait + l.span(20, l.chance(0.05) ? 1200 : 260), body },
      () => body as never
    );
  };

  private choice(ids: string[]): Json {
    const { l, s } = this;
    const scripted = s.script?.answers;
    if (scripted) {
      const next = (scripted.length > 1 ? scripted.shift() : scripted[0]) ?? {};
      return next;
    }
    if (l.chance(s.refuses)) return { refusal: l.pick(REFUSALS) };
    if (!ids.includes("listen") && l.chance(0.3))
      return { choice: "request_plan", confidence: 0.5 };
    const liked = ids.filter((id) => LIKED.test(id));
    return {
      choice: l.chance(s.refuses / 2 + 0.01)
        ? l.pick(["nonsense", "request_plan", "finish_task", "toString"])
        : l.pick(liked.length > 0 && l.chance(0.8) ? liked : ids),
      confidence: l.chance(s.refuses / 2) ? l.pick([-0.1, 1.5, 0, 1]) : 0.8,
      ...(l.chance(0.9) ? { inputTokens: l.whole(100, 2000) } : {}),
      ...(l.chance(0.9) ? { model: l.pick(["jev-a", "jev-b"]) } : {}),
    };
  }

  readonly provider: DecisionProvider = {
    reportsDispatch: true,
    choose: (state, options, signal, context) => {
      const { l, s } = this;
      this.note(
        "ask",
        structuredClone(state),
        Object.entries(options),
        context?.agentId,
        context?.deadline,
        context?.firstPersonPng ?? ""
      );
      // A picture is more likely to be refused than words are.
      const body =
        context?.firstPersonPng && !s.script && l.chance(0.1)
          ? {
              refusal: l.pick([
                "JEV_REQUEST_REJECTED",
                "DECISION_INPUT_TOO_LARGE",
              ]),
            }
          : this.choice(Object.keys(options));
      const sent = l.chance(0.9) ? 1 / 1024 : l.span(1, 200);
      const reaction: Reaction = {
        after: sent + this.span(0.06, s.think),
        sent,
        body,
      };
      const dispatch = this.clock.after(sent, () => context?.onDispatch?.());
      signal?.addEventListener("abort", () => this.clock.drop(dispatch));
      return this.later(
        this.reactions.answers,
        reaction,
        () => {
          if ("refusal" in body && typeof body["refusal"] === "string")
            throw new Error(body["refusal"]);
          return body as unknown as Decision;
        },
        signal
      ).catch((error: Error) => {
        throw error.message === "ABORTED" ? new Error("CANCELLED") : error;
      });
    },
  };

  /** The disk: it says what was written, and sometimes fails. */
  readonly files = {
    read: (): Promise<string> => {
      this.note("load");
      const { file } = this.s;
      return this.later(
        this.reactions.saves,
        { after: this.l.span(1, 20), body: file ?? null },
        () => {
          if (file === undefined || file === "!")
            throw Object.assign(new Error("no"), {
              code: file === "!" ? "EACCES" : "ENOENT",
            });
          return file;
        }
      );
    },
    write: (data: string): Promise<void> => {
      this.note("save", data);
      const fails = this.l.chance(this.s.spoils / 2);
      return this.later(
        this.reactions.saves,
        { after: this.l.span(1, this.l.chance(0.03) ? 1600 : 12), body: fails },
        () => {
          if (fails) throw new Error("EACCES: permission denied");
        }
      );
    },
  };
}

/** The steady clock at the start. */
const START = 1000 + 3 / 1024;

/** A whole run. Blood is asked the same with the reactions that this one got. */
async function whole(args: string[]): Promise<Said> {
  const s = JSON.parse(args[0]!) as RunScript;
  // The wall clock when the steady one was zero.
  const base = 1_790_000_000_000 + (s.seed % 1024) / 1024;
  const clock = new VirtualClock(base, START);
  const player = new Player(structuredClone(s), clock);
  const store = s.hasStore ? hostedMemory("/nowhere", "agent") : undefined;
  disk.files = player.files;
  const transport = new PlayerToolTransport(player.invoke);
  const controller = new EmbodiedAgentController(
    s.canGlance
      ? transport
      : {
          observe: (signal) => transport.observe(signal),
          act: (command, note) => transport.act(command, note),
        },
    player.provider,
    store
  );
  player.controller = controller;
  class Gate extends RunPause {
    override async wait(stop: AbortSignal): Promise<void> {
      player.note("park");
      await super.wait(stop);
    }
  }
  const gate = new Gate();
  await clock.run(async () => {
    const stop = new AbortController();
    for (const call of s.calls)
      clock.after(call.at, () => {
        if (call.what === "stop") stop.abort();
        else if (call.what === "pause") void gate.pause();
        else gate.resume();
      });
    const report = await controller.run(
      s.plan,
      stop.signal,
      s.hasGate === false ? undefined : gate
    );
    player.note("end", report);
  });
  return {
    answer: text(player.log),
    asked: [
      text(s.plan),
      `${s.hasStore}`,
      `${s.canGlance}`,
      text(s.calls),
      text(player.reactions),
      `${base}`,
      `${START}`,
    ],
  };
}

/** `mentioned` in `social.ts`, which does not export it. The choices use the original. */
const mentioned = (intent: string, name: string): boolean =>
  new RegExp(
    "(^|[^\\p{L}\\p{N}_-])" + name + "(?![\\p{L}\\p{N}_-])",
    "iu"
  ).test(intent);

/** Two texts, held against each other in every way that names are: `text, name`. */
function names([other, name]: string[]): string {
  return text([
    mentioned(other!, name!),
    other!.toLowerCase() === name!.toLowerCase(),
    playerNamePattern.test(other!),
    other === name
      ? 0
      : [other!, name!].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0] ===
          other
        ? -1
        : 1,
    other!.trim(),
    Array.from(other!.toLowerCase(), (c) => c.codePointAt(0)),
  ]);
}

/** For each code point: whether it can be in a name, ends a word, is blank, and its small letters. */
function letters(): string {
  let out = "";
  for (let c = 0; c < 0x110000; c++) {
    if (c >= 0xd800 && c < 0xe000) continue;
    const one = String.fromCodePoint(c);
    const small = hasNewerCase(one) ? one : one.toLowerCase();
    out += /[\p{L}\p{N}]/u.test(one) ? "1" : "0";
    out += mentioned("a" + one, "a") ? "1" : "0";
    out += one.trim() === "" ? "1" : "0";
    if (small !== one) for (const s of small) out += ` ${s.codePointAt(0)!}`;
    out += "\n";
  }
  return out;
}

/**
 * A run whose time ends, or which is stopped or paused, right when something else happens: within a
 * millisecond of one of the moments of the same run without that.
 */
async function pointed(args: string[]): Promise<Said> {
  const s = JSON.parse(args[0]!) as RunScript;
  const l = new Luck(s.seed);
  const first = JSON.parse((await whole(args)).answer) as [string, number][];
  const at = l.pick(first)[1] - START;
  const what = l.pick(["end", "end", "stop", "pause"] as const);
  if (what === "end")
    s.plan["duration_ms"] = Math.max(
      100,
      Math.min(3_600_000, Math.ceil(at) + l.pick([0, 0, 0, -1, 1]))
    );
  else {
    // Halfway between two ticks of the scripted world, so that it is never a tie.
    const near = Math.max(0, at + l.whole(-3, 3)) + 1 / 2048;
    s.calls = [{ at: near, what }];
    if (what === "pause") {
      s.hasGate = true;
      s.calls.push({ at: near + l.span(0, 300), what: "resume" });
    }
  }
  return whole([text(s)]);
}

const OPS: Record<string, (args: string[]) => Promise<string> | string> = {
  C: scene,
  D: defense,
  R: role,
  O: outcome,
  M: memory,
  F: reply,
  Q: request,
  P: pauses,
  N: names,
  L: letters,
  V: (args) => `${usablePicture(args[0])}`,
};

/** What TypeScript says to a request. */
export async function original(op: string, args: string[]): Promise<Said> {
  if (op === "W") return whole(args);
  if (op === "w") return pointed(args);
  return { answer: await OPS[op]!(args) };
}

export { embodiedPlan, freshProgress };
