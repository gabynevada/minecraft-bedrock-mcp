/**
 * What the TypeScript controller makes of the requests of `policies.ts`, in the words of
 * `policies.blood`. It uses nothing of Bun, so that Node can measure which branches it reaches.
 */
import {
  behaviorSchema,
  type BehaviorProgress,
  planBehavior,
} from "../../../src/controller/behavior.js";
import {
  type ControlResult,
  type ControlTransport,
  ReactiveController,
} from "../../../src/controller/controller.js";
import { decisionPayload } from "../../../src/controller/decision-budget.js";
import {
  type DecisionContext,
  DecisionScheduler,
} from "../../../src/controller/decision-scheduler.js";
import type { GoalRun } from "../../../src/controller/goal-kind.js";
import { agentGoalHelp } from "../../../src/controller/goal-help.js";
import { goalToolSchema } from "../../../src/controller/goals.js";
import {
  freshHuntProgress,
  huntComplete,
} from "../../../src/controller/hunt-controller.js";
import { huntGoal } from "../../../src/controller/hunt-goal.js";
import {
  type HuntGoal,
  huntGoalSchema,
  type HuntOption,
  huntPlan,
  type HuntPlan,
  type SearchMemory,
} from "../../../src/controller/hunt-policy.js";
import {
  configuredJevModel,
  type Decision,
  type DecisionBatch,
  type DecisionProvider,
  JevDecisionProvider,
} from "../../../src/controller/jev.js";
import { quietEscortObservation } from "../../../src/controller/observation-policy.js";
import {
  kitted,
  restockWanted,
  runSessions,
} from "../../../src/controller/persistent.js";
import {
  type Candidate,
  type ControlGoal,
  decisionState,
  goalSchema,
  type PolicyState,
  recordAction,
} from "../../../src/controller/policy.js";
import { protectGoal } from "../../../src/controller/protect-goal.js";
import {
  type ProtectGoal,
  protectGoalSchema,
  type ProtectOption,
  protectPlan,
  type ProtectPlan,
  refreshProtectOption,
  resolveProtect,
} from "../../../src/controller/protect-policy.js";
import { reactiveGoal } from "../../../src/controller/reactive-goal.js";
import {
  budgetedProvider,
  guardedAction,
  requiresIntervention,
} from "../../../src/controller/runtime.js";
import type { ShieldFollowupFacts } from "../../../src/controller/shield-followup.js";
import {
  refreshOption,
  resolveOption,
  type TacticalProgress,
  Tactics,
} from "../../../src/controller/tactical.js";
import type {
  AgentInput,
  AgentObservation,
  AgentSnapshot,
} from "../../../src/agent/protocol.js";
import { observationFailureReason } from "../../../src/agent/service.js";

// ── A clock that only moves when told ──────────────────────────────────────

const real = {
  now: Date.now,
  mono: performance.now.bind(performance),
  set: globalThis.setTimeout,
  clear: globalThis.clearTimeout,
  timeout: AbortSignal.timeout.bind(AbortSignal),
};
interface Timer {
  at: number;
  run: () => void;
}
export const clock = {
  wall: 0,
  mono: 0,
  /** Pending timers, for the scheduler. */
  timers: new Set<Timer>(),
  /** Whether a timer moves the clock to its time and runs at once. */
  hurry: false,
  /** The last `AbortSignal.timeout`, which only a script ends. */
  limit: { ms: 0, abort: new AbortController() },
  pass(ms: number) {
    clock.wall += ms;
    clock.mono += ms;
  },
  freeze(wall: number, mono = 0) {
    Object.assign(clock, { wall, mono, hurry: false });
    clock.timers.clear();
    Date.now = () => clock.wall;
    performance.now = () => clock.mono;
    globalThis.setTimeout = ((run: () => void, ms = 0) => {
      const timer = { at: clock.wall + ms, run };
      if (clock.hurry)
        queueMicrotask(() => {
          clock.pass(ms);
          run();
        });
      else clock.timers.add(timer);
      return timer;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((timer: Timer) =>
      clock.timers.delete(timer)) as unknown as typeof clearTimeout;
    AbortSignal.timeout = (ms: number) => {
      clock.limit = { ms, abort: new AbortController() };
      return clock.limit.abort.signal;
    };
  },
  release() {
    Date.now = real.now;
    performance.now = real.mono;
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
    AbortSignal.timeout = real.timeout;
  },
};

// ── Showing ────────────────────────────────────────────────────────────────

type Option = HuntOption & ProtectOption & { blocks?: Candidate["blocks"] };
const orNull = (value: unknown) => (value === undefined ? null : value);

function showOption(o: Partial<Option>): unknown[] {
  return [
    o.description,
    o.phase ?? "",
    orNull(o.input),
    o.item ? [o.item.slot, o.item.type, o.item.fingerprint ?? ""] : null,
    o.evidence?.event_id ?? null,
    o.quarry ?? null,
    o.sighting ? [o.sighting.name, o.sighting.tick] : null,
    orNull(o.blocks),
  ];
}
type Plan = Partial<HuntPlan & ProtectPlan> &
  Pick<HuntPlan, "questions" | "branches">;
function showPlan(p: Plan): unknown[] {
  return [
    orNull(p.reason),
    orNull(p.waiting),
    p.routine === undefined
      ? "absent"
      : p.routine === null
        ? "watch"
        : showOption(p.routine),
    Object.entries(p.questions).map(([id, q]) => [
      id,
      q.instructions,
      Object.entries(q.options),
    ]),
    Object.entries(p.branches).map(([name, choices]) => [
      name,
      Object.entries(choices).map(([key, o]) => [key, showOption(o)]),
    ]),
    p.state,
  ];
}
const message = (e: unknown) => (e instanceof Error ? e.message : "?");

// ── Single calls ───────────────────────────────────────────────────────────

type CombatGoal = ProtectGoal | HuntGoal;
const combatGoal = (text: string): CombatGoal => {
  const raw = JSON.parse(text) as { type: string };
  return raw.type === "protect"
    ? protectGoalSchema.parse(raw)
    : huntGoalSchema.parse(raw);
};
const planFor = (
  goal: CombatGoal,
  view: AgentObservation,
  memory: SearchMemory,
  followup?: ShieldFollowupFacts
): Plan =>
  goal.type === "protect"
    ? protectPlan(goal, view, followup)
    : huntPlan(goal, view, memory);

function combat(a: string[]): unknown {
  const goal = combatGoal(a[0]!);
  const view = JSON.parse(a[1]!) as AgentObservation;
  clock.freeze(Number(a[2]));
  const memory = JSON.parse(a[3]!) as SearchMemory;
  const followup = a[6] ? (JSON.parse(a[6]) as ShieldFollowupFacts) : undefined;
  const plan = planFor(goal, view, memory, followup);
  const out: unknown[] = [
    showPlan(plan),
    [orNull(memory.origin), memory.index],
    (JSON.parse(a[4]!) as DecisionBatch[]).map((batch) => {
      try {
        return showOption(
          goal.type === "protect"
            ? resolveProtect(plan as ProtectPlan, batch)
            : resolveOption(plan as HuntPlan, batch)
        );
      } catch (e) {
        return message(e);
      }
    }),
  ];
  if (a[5]) {
    const fresh = planFor(goal, JSON.parse(a[5]) as AgentObservation, memory);
    out.push(
      Object.values(plan.branches)
        .flatMap((b) => Object.values(b))
        .map((o) => {
          const again =
            goal.type === "protect"
              ? refreshProtectOption(fresh as ProtectPlan, o)
              : refreshOption(fresh as HuntPlan, o);
          return again ? showOption(again) : null;
        })
    );
  }
  return out;
}

/** The provider that `reactive-goal.ts` puts before Jev, caught as it starts its controller. */
async function ruled(
  goal: ControlGoal,
  decision: string,
  choices: Record<string, string>,
  has: boolean,
  view: AgentObservation
): Promise<Decision | null> {
  let answer: Decision | null = null;
  const asked: DecisionProvider = {
    choose: () => {
      throw new Error("asked");
    },
  };
  const run = {
    status: {
      decision,
      limits: { max_actions: 1 },
      expires_at: clock.wall + 1000,
      generation: view.generation,
    },
    base: { actions: 0, decisions: 0, tokens: 0 },
    transport: {},
    provider: has ? asked : undefined,
    signal: new AbortController().signal,
  } as unknown as GoalRun;
  // The provider is made inside `run`, so its controller is asked for one decision.
  const original = Object.getOwnPropertyDescriptor(
    ReactiveController.prototype,
    "run"
  )!;
  ReactiveController.prototype.run = async function (this: unknown) {
    const { provider } = this as { provider: DecisionProvider };
    try {
      answer = await provider.choose({}, choices, run.signal);
    } catch {
      answer = null;
    }
    return {} as ControlResult;
  };
  try {
    await reactiveGoal.run(goal, run);
  } finally {
    Object.defineProperty(ReactiveController.prototype, "run", original);
  }
  return answer;
}

async function simple(a: string[]): Promise<unknown> {
  clock.freeze(0);
  const goal = goalSchema.parse(JSON.parse(a[0]!));
  const view = JSON.parse(a[1]!) as AgentObservation;
  const progress = JSON.parse(a[2]!) as PolicyState;
  const behavior = behaviorSchema.parse(JSON.parse(a[3]!));
  const threats = JSON.parse(a[4]!) as BehaviorProgress;
  const c = planBehavior(goal, view, progress, behavior, threats);
  const choices = Object.entries(c.plan.candidates);
  const first = choices[0]?.[1];
  const out: unknown[] = [
    c.goal,
    // It holds the progress itself, which the receipt changes below.
    structuredClone(decisionState(c.goal, view, c.progress)),
    orNull(c.plan.reason),
    c.plan.complete ?? false,
    choices.map(([key, o]) => [key, showOption(o)]),
    threats.retreating,
    { ...threats.retreat },
  ];
  const texts = Object.fromEntries(choices.map(([k, o]) => [k, o.description]));
  for (const mode of ["auto", "rules", "jev"])
    for (const has of [true, false])
      out.push(await ruled(goal, mode, texts, has, view));
  const input = first ? (first.input ?? ({} as AgentInput)) : null;
  out.push(
    guardedAction(
      input ?? { action: "stop" },
      view,
      "request",
      3000,
      first?.blocks
    )
  );
  const receipt = JSON.parse(a[5]!) as AgentSnapshot;
  let done: unknown;
  try {
    done = recordAction(
      c.progress,
      c.goal,
      input ?? { action: "stop" },
      receipt.action!
    );
  } catch {
    done = "error";
  }
  out.push(done, c.progress);
  return out;
}

function request(text: string): unknown {
  const parsed = goalToolSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return { refused: parsed.error.message };
  const r = parsed.data;
  if (r.action === "list") return ["list"];
  if (r.action === "wait") return ["wait", r.goal_id, r.wait_ms];
  if (r.action === "update")
    return [
      "update",
      r.goal_id,
      r.behavior,
      [
        reactiveGoal.validate({ type: "farm" } as ControlGoal, r.behavior),
        protectGoal.validate({} as ProtectGoal, r.behavior),
        huntGoal.validate({} as HuntGoal, r.behavior),
      ].map((why) => why ?? ""),
    ];
  if (r.action !== "start") return [r.action, r.goal_id];
  const kind =
    r.goal.type === "protect"
      ? protectGoal.validate(r.goal, r.behavior)
      : r.goal.type === "hunt"
        ? huntGoal.validate(r.goal, r.behavior)
        : reactiveGoal.validate(r.goal, r.behavior);
  return [
    "start",
    r.agent ?? "",
    r.agent_id ?? "",
    r.request_id,
    r.goal,
    r.behavior,
    r.limits,
    r.decision,
    kind ?? "",
  ];
}

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

type Event = [number, string, ...unknown[]];
async function schedule(text: string): Promise<unknown> {
  const [most, pending, ms, events] = JSON.parse(text) as [
    number,
    number,
    number,
    Event[],
  ];
  clock.freeze(0);
  let s: DecisionScheduler;
  try {
    s = new DecisionScheduler(most, pending, ms);
  } catch (e) {
    return message(e);
  }
  const asked: {
    abort: AbortController;
    release?: () => void;
    said?: string;
    told?: boolean;
  }[] = [];
  const out: unknown[] = [];
  for (const [at, what, ...rest] of events) {
    // Timers that are due run before the next event, as in an event loop.
    for (;;) {
      const due = [...clock.timers]
        .filter((t) => t.at <= at)
        .sort((x, y) => x.at - y.at)[0];
      if (!due) break;
      clock.timers.delete(due);
      clock.wall = due.at;
      due.run();
    }
    clock.wall = at;
    if (what === "ask") {
      const [agent, combatFirst, deadline] = rest as [
        string | null,
        boolean,
        number | null,
      ];
      const one: (typeof asked)[number] = { abort: new AbortController() };
      asked.push(one);
      const context: DecisionContext | undefined =
        agent === null
          ? undefined
          : {
              agentId: agent,
              ...(combatFirst ? { priority: "combat" as const } : {}),
              ...(deadline === null ? {} : { deadline }),
            };
      s.acquire(one.abort.signal, context).then(
        (release) => {
          one.release = release;
          one.said = "granted";
        },
        (e: unknown) => {
          one.said = message(e);
        }
      );
    } else if (what === "cancel") {
      const one = asked[rest[0] as number];
      if (one && !one.told) one.abort.abort();
    } else if (what === "release") asked[rest[0] as number]?.release?.();
    await flush();
    out.push(
      asked.flatMap((one, i) => {
        if (one.told || !one.said) return [];
        one.told = true;
        return [[i, one.said]];
      })
    );
  }
  return out;
}

async function budget(text: string): Promise<unknown> {
  const [most, events] = JSON.parse(text) as [number, boolean[]];
  const b = {
    model_calls: 0,
    model_attempts: 0,
    limits: { max_model_calls: most },
    reason: "",
  };
  const out: unknown[] = [];
  for (const [i, sent] of events.entries()) {
    const inner: DecisionProvider = {
      reportsDispatch: true,
      choose: async (_s, _o, _a, context) => {
        if (sent) context!.onDispatch!();
        return { choice: "", confidence: 1 };
      },
      evaluate: async (_s, _q, _a, context) => {
        if (sent) context!.onDispatch!();
        return { answers: {}, inputTokens: 0 };
      },
    };
    const p = budgetedProvider(inner, "a", b);
    const signal = new AbortController().signal;
    const ok = await (
      i % 2 ? p.choose({}, {}, signal) : p.evaluate!({}, {}, signal)
    ).then(
      () => true,
      () => false
    );
    out.push([
      ok,
      b.model_calls,
      b.model_attempts,
      b.reason === "MODEL_CALL_LIMIT",
    ]);
  }
  return out;
}

/** What a goal kind registers with the pack, caught on its way. */
async function registration(
  goal: CombatGoal,
  killed: string[],
  known: string,
  now: number
): Promise<Record<string, unknown>> {
  let config: Record<string, unknown> = {};
  const catchIt = async (_id: string, given: unknown) => {
    if (given) config = given as typeof config;
    return { success: false, message: "caught" };
  };
  const status = {
    agent_id: "a",
    created_at: now,
    expires_at: now + 5,
    limits: { max_actions: 1 },
    hunt: { ...freshHuntProgress(), killed: [...killed] },
    protection: {
      phase: "",
      observed_damage: 0,
      questions: 0,
      ...(known ? { player_entity_id: known } : {}),
    },
  };
  const abort = new AbortController();
  const run = {
    status,
    signal: abort.signal,
    base: { actions: 0, decisions: 0, tokens: 0 },
    agents: {
      hunt: catchIt,
      protection: async (id: string, given: unknown) => {
        abort.abort();
        return catchIt(id, given);
      },
      execute: async () => ({ success: true, data: { lifecycle: "alive" } }),
      selfState: async () => ({ generation: "g" }),
      observe: async () => ({ success: false }),
    },
    transport: {},
  } as unknown as GoalRun;
  await (
    goal.type === "hunt" ? huntGoal.run(goal, run) : protectGoal.run(goal, run)
  ).catch(() => {});
  return { ...config, registration: "reg" };
}

async function rules(a: string[]): Promise<unknown> {
  const view = JSON.parse(a[0]!) as AgentObservation;
  const now = Number(a[2]);
  const killed = JSON.parse(a[3]!) as string[];
  const goal = combatGoal(a[5]!);
  clock.freeze(now);
  clock.hurry = true;
  const recovery = { recoveries: 0, joins: 0, respawns: 0, resupplies: 0 };
  const out: unknown[] = [
    quietEscortObservation(view, a[1]!),
    kitted(view),
    restockWanted({ ...recovery, next_resupply_at: now }, view),
    restockWanted({ ...recovery, next_resupply_at: now + 1 }, view),
  ];
  // A hunt that is over registers nothing, so its config comes from a goal without an end.
  const config = await registration(
    goal.type === "hunt" ? { ...goal, until: "limit" } : goal,
    killed,
    a[4]!,
    now
  );
  out.push(goal.type === "hunt" ? { ...config, until: goal.until } : config);
  if (goal.type === "hunt")
    for (const kills of [0, 1])
      out.push(huntComplete(goal, { ...freshHuntProgress(), kills, killed }));
  return out;
}

/** The wait between two sessions of a persistent goal after `idle` that did nothing. */
async function sessionPause(reason: string, idle: number): Promise<number> {
  clock.freeze(0);
  clock.hurry = true;
  const abort = new AbortController();
  let last = 0;
  let sessions = 0;
  await runSessions(
    {
      status: { expires_at: 1e15, limits: { max_actions: 1e9 }, reason: "" },
      signal: abort.signal,
      base: { actions: 0, decisions: 0, tokens: 0 },
    } as unknown as GoalRun,
    {
      persistent: true,
      unavailable: "",
      settling: "REJOIN_PENDING",
      recovering: () => {
        last = clock.wall;
      },
      session: async () => {
        if (++sessions > idle + 1) abort.abort();
        else if (sessions > 1) last = clock.wall;
        return {
          state: "needs_plan",
          reason: sessions === idle + 1 ? reason : "OTHER",
          // The first session did something, so that the next one starts to count.
          actions: sessions === 1 ? 1 : 0,
          decisions: 0,
          inputTokens: 0,
          elapsedMs: 0,
        };
      },
    }
  );
  return clock.wall - last;
}

function angles(text: string): unknown {
  const bits = (x: number) =>
    new BigUint64Array(new Float64Array([x]).buffer)[0]!.toString();
  return (JSON.parse(text) as [number, number][]).map(([y, x]) => [
    bits(Math.atan2(y, x)),
    bits(Math.hypot(x, y, x / 3)),
    bits(Math.hypot(x, y)),
    Math.abs(y).toFixed(1),
  ]);
}

/** The body that the client sends, or what it makes of an answer, with a stand-in for `fetch`. */
async function client(
  model: string,
  state: unknown,
  questions: Parameters<JevDecisionProvider["evaluate"]>[1],
  answer: string,
  context?: DecisionContext
): Promise<{ body: string; batch: DecisionBatch | string }> {
  clock.release();
  let body = "";
  const provider = new JevDecisionProvider({
    apiKey: "none",
    model,
    fetch: (async (_url: string, init: RequestInit) => {
      body = init.body as string;
      return new Response(answer);
    }) as unknown as typeof fetch,
  });
  const batch = await provider
    .evaluate(state, questions, new AbortController().signal, context)
    .catch(message);
  return { body, batch };
}

// ── Sessions ───────────────────────────────────────────────────────────────

export interface Try {
  took: number;
  view?: AgentObservation;
  error?: string;
  timeout?: boolean;
  abort?: boolean;
}
export type Step = { do: string } & Partial<{
  profile: "combat" | "escort";
  generation: string;
  tries: Try[];
  took: number;
  batch: DecisionBatch;
  error: string;
  abort: boolean;
  throw: boolean;
  snapshot: AgentSnapshot;
  action: AgentInput["action"];
  choice: number;
  /** Counts only choices of this kind, if there are any. */
  kind: string;
  /** Answers with something offered instead of `batch`, or asks to reassess. */
  fit: number;
  reassess: boolean;
  reason: string;
  phase: string;
  ms: number;
}>;
export interface SessionScript {
  goal: Record<string, unknown>;
  wall: number;
  mono: number;
  max_actions: number;
  expires_at: number;
  steps: Step[];
}

/** From `protect-controller.ts` and `hunt-controller.ts`, where nothing else can reach them. */
const VISIBILITY = {
  protect: [
    "DEFENSE_ATTACKER_NOT_VISIBLE",
    "DEFENSE_PLAYER_NOT_RECENTLY_SEEN",
    "DEFENSE_PLAYER_OCCLUDED",
    "BOW_AIM_LOST",
  ],
  hunt: [
    "HUNT_TARGET_NOT_VISIBLE",
    "DEFENSE_ATTACKER_NOT_VISIBLE",
    "BOW_AIM_LOST",
  ],
};
const coverage = (phase: string) =>
  phase === "watch" || phase === "escort"
    ? "watching"
    : phase === "search"
      ? "lost_contact"
      : [
            "impaired",
            "waiting_for_jev",
            "reassessing",
            "reacquiring",
            "revalidating",
            "reobserving",
            "waiting_for_landing",
            "escalated",
          ].includes(phase)
        ? "impaired"
        : "responding";

type Progress = TacticalProgress<string, unknown> & {
  kills?: number;
  coverage?: string;
};

async function session(text: string): Promise<unknown> {
  const script = JSON.parse(text) as SessionScript;
  const goal = combatGoal(JSON.stringify(script.goal));
  const protects = goal.type === "protect";
  clock.freeze(script.wall, script.mono);
  clock.hurry = true;
  const abort = new AbortController();
  const progress: Progress = protects
    ? { phase: "starting", observed_damage: 0, questions: 0 }
    : (freshHuntProgress() as Progress);
  let step: Step = { do: "" };
  let attempt = 0;
  let sentOrder: AgentInput | undefined;
  const transport: ControlTransport = {
    observe: async () => {
      const one = step.tries![attempt++]!;
      if (one.timeout) {
        clock.pass(clock.limit.ms);
        clock.limit.abort.abort();
        return new Promise(() => {});
      }
      clock.pass(one.took);
      if (one.abort) {
        abort.abort();
        return new Promise(() => {});
      }
      if (one.error) throw new Error(one.error);
      return structuredClone(one.view!);
    },
    act: async (input) => {
      sentOrder = input;
      clock.pass(step.took!);
      if (step.throw) throw new Error("thrown");
      return JSON.parse(
        JSON.stringify(step.snapshot).replaceAll("ACTION_ID", input.request_id!)
      ) as AgentSnapshot;
    },
  };
  const t = new Tactics<string, unknown>(transport, {
    signal: abort.signal,
    maxActions: script.max_actions,
    expiresAt: script.expires_at,
    progress,
    report: (phase) => {
      progress.phase = phase;
      if (protects) progress.coverage = coverage(phase);
    },
    visibilityReasons: VISIBILITY[goal.type],
    combatMeasures: (v): Record<string, number> =>
      protects
        ? {
            protector_damage: v.protection!.observed_self_damage ?? 0,
            ward_damage: v.protection!.observed_damage,
          }
        : {
            hunter_damage: v.hunt!.observed_self_damage,
            quarry_damage: v.hunt!.observed_quarry_damage,
          },
    escalationContext: (v) =>
      protects
        ? {
            protected_player_visible: v.visible.some(
              (e) => e.entity_id === v.protection!.player_entity_id
            ),
            observed_damage: v.protection?.observed_damage ?? 0,
          }
        : {
            quarry_visible:
              !!v.hunt &&
              v.hunt.quarry.some(
                (q) =>
                  q.state === "hunting" &&
                  v.visible.some((e) => e.entity_id === q.entity_id)
              ),
            kills: progress.kills,
          },
    evaluate: async () => {
      clock.pass(step.took!);
      if (step.abort) abort.abort();
      if (step.error) throw new Error(step.error);
      return step.fit === undefined ? step.batch! : fitting(step.fit);
    },
  });
  let view: AgentObservation | undefined;
  let plan: Plan = { questions: {}, branches: {} };
  let previous: { at: number; health?: number; damage: number } | undefined;
  const memory: SearchMemory = { index: 0, searched: {} };
  const choice = (): Option | undefined => {
    const all = [
      ...(plan.routine ? [plan.routine] : []),
      ...Object.values(plan.branches)
        .flatMap((b) => Object.values(b))
        .filter((o) => o.input),
    ];
    const some = all.filter((o) => o.input?.behavior?.kind === step.kind);
    const from = step.kind && some.length ? some : all;
    return from[step.choice! % from.length] as Option | undefined;
  };
  const fitting = (n: number): DecisionBatch => {
    const activities = Object.keys(plan.questions["activity"]!.options);
    const activity = activities[n % activities.length]!;
    const options = Object.keys(plan.questions[activity]!.options);
    const own = options.length - 1;
    return {
      answers: {
        activity: { choice: activity, confidence: 0.5 },
        [activity]: {
          choice: step.reassess || !own ? "reassess" : options[n % own]!,
          confidence: 1,
        },
      },
      inputTokens: 7,
    };
  };
  /** The order that the two controllers make of an option. */
  const permitted = (o: Option, v: AgentObservation): AgentInput => {
    const input = t.inputFor(o, v);
    const base = {
      generation: v.generation,
      agent_id: v.self.agent_id!,
      tick: v.tick,
      max_age_ticks: 40,
      ...input.guard,
    };
    if (o.quarry)
      input.guard = {
        ...base,
        hunt: { registration: "reg", quarry_id: o.quarry },
      };
    else if (o.evidence)
      input.guard = {
        ...base,
        defense: {
          registration: "reg",
          event_id: o.evidence.event_id,
          attacker_id: o.evidence.attacker_id!,
        },
      };
    return input;
  };
  /** What the two controllers send with their questions. */
  const questionState = (v: AgentObservation) => {
    const damage = protects
      ? v.protection!.observed_damage
      : v.hunt!.observed_quarry_damage;
    const state = {
      observation: plan.state,
      feedback: {
        last_action: progress.last_action,
        last_behavior: progress.last_behavior,
        recent_combat: progress.recent_combat,
        combat_outcome_note: protects
          ? "Recent measured intervals within this goal only. Damage is not causally attributed to a maneuver; commanded steps are not successful dodges. No persistent training."
          : "Recent measured intervals within this goal only. Damage is not causally attributed to a maneuver. No persistent training.",
        reassessment: progress.reassessment,
        combat_recovery: progress.combat_recovery,
        landing_waits: progress.landing_waits,
        observed_changes: previous
          ? {
              elapsed_ms: Date.now() - previous.at,
              ...(v.self.health !== undefined && previous.health !== undefined
                ? {
                    [protects
                      ? "protector_health_delta"
                      : "hunter_health_delta"]: v.self.health - previous.health,
                  }
                : {}),
              [protects
                ? "protected_player_damage_delta"
                : "quarry_damage_delta"]: damage - previous.damage,
            }
          : undefined,
        selected_item: progress.selected_item,
        decision_error: progress.decision_error,
      },
    };
    previous = {
      at: Date.now(),
      ...(v.self.health !== undefined ? { health: v.self.health } : {}),
      damage,
    };
    return JSON.parse(JSON.stringify(state)) as unknown;
  };
  const showEnd = (r: ControlResult) => [
    "end",
    r.state,
    r.reason,
    r.actions,
    r.decisions,
    r.inputTokens,
    r.elapsedMs,
  ];
  const carryOut = async (): Promise<unknown> => {
    switch (step.do) {
      case "observe": {
        attempt = 0;
        const v = await t.observe(step.generation!, step.profile);
        t.observed(v);
        view = v;
        return "seen";
      }
      case "plan": {
        if (!view) return "blind";
        const followup = protects ? t.shieldFollowup(view) : undefined;
        plan = planFor(goal, view, memory, followup);
        t.offered(plan as ProtectPlan);
        return showPlan(plan);
      }
      case "decide": {
        if (!view) return "blind";
        if (!Object.keys(plan.questions).length) return "nothing";
        const state = questionState(view);
        const d = await t.decide(state, plan.questions, (batch) =>
          resolveOption(plan as ProtectPlan, batch)
        );
        return [
          "selected" in d
            ? showOption(d.selected)
            : "done" in d
              ? showEnd(d.done)
              : "retry" in d
                ? "retry"
                : "aborted",
          state,
        ];
      }
      case "act": {
        if (!view) return "blind";
        let input: AgentInput;
        if (step.action)
          input = {
            action: step.action,
            ...(step.action === "move" ? { forward: 1 } : {}),
          };
        else {
          const o = choice();
          if (!o) return "nothing";
          input = permitted(o, view);
        }
        sentOrder = undefined;
        const done = await t.act(input, view);
        return sentOrder ? [done, sentOrder] : done;
      }
      case "selected": {
        const o = choice();
        if (o) t.selected(o);
        return null;
      }
      case "sight":
        t.visibilityFailure(step.reason!);
        return null;
      case "expired":
        return t.visibilityExpired();
      case "discard":
        t.discardShield(step.reason!);
        return null;
      case "abort":
        abort.abort();
        return null;
      case "forgive":
        t.failures = 0;
        return null;
      case "report":
        progress.phase = step.phase!;
        if (protects) progress.coverage = coverage(step.phase!);
        return null;
      case "sleep":
        clock.pass(step.ms!);
        return null;
      case "failed":
        return showEnd(t.failed(new Error(step.reason)));
      default:
        return showEnd(t.ended());
    }
  };
  const out: string[] = [];
  for (step of script.steps) {
    let said: unknown;
    try {
      said = await carryOut();
    } catch (e) {
      said = {
        fault:
          message(e) === "thrown"
            ? `thrown after ${JSON.stringify(sentOrder)}`
            : message(e),
      };
    }
    out.push(
      JSON.stringify([
        said,
        clock.wall,
        t.actions,
        t.decisions,
        t.inputTokens,
        t.failures,
        progress,
      ])
    );
  }
  return `[${out.join(",")}]`;
}

// ── All of them ────────────────────────────────────────────────────────────

/** The answer to one request, as JSON. */
export async function original(op: string, a: string[]): Promise<string> {
  try {
    const said = await answer(op, a);
    return typeof said === "string" && "PJXT".includes(op)
      ? said
      : JSON.stringify(said);
  } catch (e) {
    return JSON.stringify({ fault: message(e) });
  } finally {
    clock.release();
  }
}

type Questions = Parameters<typeof decisionPayload>[2];
async function answer(op: string, a: string[]): Promise<unknown> {
  switch (op) {
    case "C":
      return combat(a);
    case "M":
      return simple(a);
    case "G":
      return request(a[0]!);
    case "P":
      return decisionPayload(
        a[0]!,
        JSON.parse(a[1]!),
        JSON.parse(a[2]!) as Questions
      );
    case "J": {
      const questions = JSON.parse(a[2]!) as Questions;
      const { body, batch } = await client(
        a[0]!,
        JSON.parse(a[1]!),
        questions,
        "{}",
        a[3] ? { agentId: "a", firstPersonPng: a[3] } : undefined
      );
      if (!body) throw new Error(typeof batch === "string" ? batch : "no body");
      // Its picture has a random name.
      const id = /"earlier_first_person_view":"([-0-9a-f]{36})"/.exec(
        body
      )?.[1];
      return id ? body.replaceAll(id, a[4]!) : body;
    }
    case "A": {
      const questions = JSON.parse(a[1]!) as Questions;
      const { batch } = await client("m", {}, questions, a[0]!);
      if (typeof batch === "string") throw new Error(batch);
      const alone = Object.keys(questions).length === 1;
      const single = alone
        ? await new JevDecisionProvider({
            apiKey: "none",
            fetch: (async () => new Response(a[0])) as unknown as typeof fetch,
          }).choose(
            {},
            questions["action"]!.options,
            new AbortController().signal
          )
        : { choice: "", confidence: 0 };
      return [
        Object.entries(batch.answers),
        batch.inputTokens,
        batch.model,
        alone
          ? single
          : {
              ...(batch.answers["action"] ?? single),
              ...(batch.model ? { model: batch.model } : {}),
              inputTokens: batch.inputTokens,
            },
      ];
    }
    case "S":
      return schedule(a[0]!);
    case "B":
      return budget(a[0]!);
    case "R":
      return rules(a);
    case "X":
      return session(a[0]!);
    case "T":
      return JSON.stringify(JSON.parse(a[0]!));
    case "N":
      return angles(a[0]!);
    case "I":
      return [
        requiresIntervention(a[0]!),
        observationFailureReason(a[0]),
        // Some reasons end even a persistent goal.
        await sessionPause(
          requiresIntervention(a[0]!) ? "OTHER" : a[0]!,
          Number(a[1])
        ),
        180001,
        agentGoalHelp,
      ];
    case "V":
      return a[0]
        ? configuredJevModel(a[1] === "none" ? {} : { TYPESAFE_MODEL: a[1] })
        : null;
    default:
      throw new Error(`unknown request ${op}`);
  }
}

/** Milliseconds times a thousand for reading an observation, planning, and writing the request. */
export function timeOriginal(goalText: string, text: string, rounds: number) {
  const goal = combatGoal(goalText);
  const now = performance.now.bind(performance);
  const real = Date.now;
  // The hits in the scene are of another day.
  Date.now = () => 1_790_000_000_000;
  const out = {
    read: [] as number[],
    plan: [] as number[],
    payload: [] as number[],
  };
  try {
    for (let i = 0; i < rounds; i++) {
      const a = now();
      const view = JSON.parse(text) as AgentObservation;
      const b = now();
      const plan = planFor(goal, view, { index: 0, searched: {} });
      const c = now();
      decisionPayload("jev", plan.state, plan.questions);
      const d = now();
      out.read.push((b - a) * 1000);
      out.plan.push((c - b) * 1000);
      out.payload.push((d - c) * 1000);
    }
  } finally {
    Date.now = real;
  }
  return out;
}
