/**
 * A simulated world with managed players, for agents.ts. It follows
 * behavior-pack/src/agent-controller.ts in who may do what, in which order and with which refusals,
 * but its actions only take time. Everything in it is the same on every run, so that two of them can
 * be compared.
 */
import assert from "node:assert/strict";
import {
  gameplayPolicyError,
  playerPolicyError,
  type AgentAction,
  type AgentInput,
  type AgentTask,
} from "../../src/agent/protocol.js";
import type { AgentChange } from "../../src/agent/events.js";
import { JobEngine } from "../../src/jobs/engine.js";
import type { JobTask } from "../../src/jobs/protocol.js";
import type { Task, TaskResult } from "../../src/transport/pack-bridge.js";
import { makePlayer } from "../../tests/helpers/fake-world.js";
import {
  Pack,
  ScriptedWorld,
  type JsonObject,
  type Reply,
  type Script,
} from "./two-bridges.js";

interface Running {
  result: AgentAction;
  /** When it ends, on the clock of its player. */
  due: number;
  /** How often a bridge has asked about it. */
  looks: number;
  /** Something other than time ends it now. */
  over?: true;
  /** Why it fails in the end. */
  reason: string | null;
  ticks: number;
}

export interface FakeAgent {
  identity: string;
  name: string;
  playerName: string;
  lifecycle: "alive" | "absent" | "dead";
  owner: string;
  principal?: string | undefined;
  gamemode: string;
  renewed: number;
  history: Map<string, { signature: string; result: AgentAction }>;
  queue: AgentInput[];
  current?: Running | undefined;
  /** The player's own clock, in milliseconds. See {@link AgentWorld.pace}. */
  clock: number;
  /** Until when calls wait for which action, on that clock. */
  waits: Map<string, number>;
  batch?:
    | { result: AgentAction; steps: AgentInput[]; results: AgentAction[] }
    | undefined;
  last?: AgentAction;
  yaw: number;
  createId: string | undefined;
  createSignature: string;
  appearance: unknown;
}

const refuse = (reason: string): never => {
  throw new Error(reason);
};
const reading = ["status", "list", "inventory"];

/** How long an action takes in milliseconds, why it fails, if it does, and what its receipt shows. */
export interface Planned {
  ms: number;
  reason?: string;
  evidence?: Record<string, unknown>;
}
function plan(input: AgentInput): Planned {
  switch (input.action) {
    case "move":
    case "use":
    case "wait":
    case "block":
      return { ms: input.duration_ms! };
    case "navigate":
      return input.position!.y > 200
        ? { ms: 0, reason: "TARGET_TOO_FAR" }
        : { ms: 130 };
    case "mine":
      return input.position!.y === 0
        ? { ms: 100, reason: "NO_BLOCK" }
        : { ms: 110 };
    case "attack":
      return input.entity_id ? { ms: 100 } : { ms: 0, reason: "NO_TARGET" };
    case "behavior":
    case "equip":
    case "rename":
    case "appearance":
    case "join":
    case "create":
    case "leave":
    case "stop":
    case "remove":
    case "craft":
    case "chat":
      return { ms: 0 };
    default:
      return { ms: 100 };
  }
}

export class AgentWorld extends ScriptedWorld {
  readonly agents = new Map<string, FakeAgent>();
  readonly changes: AgentChange[] = [];
  /** Players who came or left, for the pack to report. */
  readonly roster: Array<{ name: string; here: boolean }> = [];
  /** How long the pack leaves a player to a controller that is silent. */
  leaseMs = 15_000;
  /** Renews every lease, even a lost one. When a bridge notices a loss depends on its timer. */
  renewsAll = false;
  /** Whether the pack settles only once no job has work left. */
  finishesJobs = false;
  /**
   * What makes time pass for an action. The real clock would have it end during one look of a bridge
   * and between two looks of the other, whenever the machine is late.
   *
   * - `waits`: a call that waits for it, as soon as the pack is idle, if the call waits long enough.
   *   An action that nobody waits for goes on until something stops it.
   * - `held`: nothing. It goes on until something else ends it, such as a stop or an event.
   * - `clock`: the real clock, for what is about time itself.
   */
  pace: "waits" | "held" | "clock" = "waits";
  /** How often a bridge must ask about an action before it can end. */
  looksNeeded = 0;
  /** How long a call waits that does not say so. A step of a sequence waits 31 seconds. */
  usualWait = 1000;
  /** How many tasks of the call got no answer, by the script. */
  silenced = 0;
  /** Which player had its lease renewed, and when. */
  readonly renewals: Array<{ agent: string; at: number }> = [];
  private made = 0;

  /** A script counts the tasks of a call, and renewals belong to none. */
  override perform(task: Task): TaskResult & Reply {
    if (task.type === "agentOp" && task.op === "lease")
      return this.executeTask(task);
    const result = super.perform(task);
    if (result.silent) this.silenced++;
    return result;
  }

  override begin(script: Script | undefined): void {
    super.begin(script);
    this.silenced = 0;
  }

  generation: string;
  override jobs: JobEngine;

  constructor(generation: string) {
    super({ players: [makePlayer("Gaby")] });
    this.generation = generation;
    this.jobs = this.newJobs();
  }

  /** Has a player in the world that nobody controls, without any call. `principal` made it. */
  add(identity: string, name: string, principal?: string): void {
    this.agents.set(identity, {
      identity,
      name,
      playerName: name,
      lifecycle: "alive",
      owner: "",
      principal,
      gamemode: "survival",
      renewed: Date.now(),
      history: new Map(),
      queue: [],
      clock: 0,
      waits: new Map(),
      yaw: 45,
      createId: undefined,
      createSignature: "",
      appearance: undefined,
    });
  }

  /** Forgets everything that ran, and everybody who was there. */
  restart(generation: string): void {
    for (const m of this.agents.values()) {
      m.owner = "";
      m.current = m.batch = undefined;
      m.queue = [];
      m.lifecycle = "absent";
    }
    this.players = this.players.slice(0, 1);
    this.roster.length = 0;
    this.generation = generation;
    this.jobs = this.newJobs();
  }

  private newJobs(): JobEngine {
    return new JobEngine(this.generation, {
      acquire: (task) => this.acquire(task),
      transferredAgent: (context) =>
        (context as AgentTask | undefined)?.identity,
      release: (context) => {
        const m = this.agents.get((context as AgentTask)?.identity);
        if (m) this.release(m, (context as AgentTask).owner);
      },
      completed: (id, scope) => void this.endedJobs.push({ id, scope }),
      start: (op, index, context) => {
        if (op.type === "command") {
          const { statusCode, statusMessage } = this.perform({
            type: "cmd",
            id: "job",
            cmd: op.command,
          });
          const done = { success: statusCode >= 0, message: statusMessage };
          return { poll: () => done, cancel: () => {} };
        }
        const actor = context as AgentTask;
        const slow = op.type === "build" && op.block.includes("slow");
        // As with actions, a job goes by its own steps and not by the clock.
        let polls = 0;
        if (op.type === "build")
          return {
            poll: () =>
              slow || ++polls < 4
                ? undefined
                : op.block.includes("nothing")
                  ? { success: false, message: "INVALID_BLOCK" }
                  : { success: true, message: "PLACED" },
            cancel: () => {},
          };
        if (op.type !== "agent") return refuse("UNSUPPORTED");
        const why = gameplayPolicyError(op.input);
        let action: AgentAction | undefined;
        return {
          poll: () => {
            if (why) return { success: false, message: "OPERATION_FORBIDDEN" };
            if (!action) {
              const m = this.agents.get(actor.identity)!;
              const request_id = `${actor.owner}:${index}`;
              m.waits.set(request_id, Infinity);
              action = this.start(m, { ...op.input, request_id });
            }
            if (["queued", "running"].includes(action.state)) return undefined;
            return {
              success: action.state === "completed",
              message: action.reason ?? action.state,
            };
          },
          cancel: () => {},
        };
      },
    });
  }

  private acquire(task: JobTask): AgentTask | undefined {
    if (task.input.kind !== "agent") {
      if (task.scope.startsWith("agent:")) refuse("OPERATION_FORBIDDEN");
      return undefined;
    }
    if (!task.actor) refuse("AGENT_CONTEXT_REQUIRED");
    const actor = task.actor!;
    const m = this.find(actor);
    if (m.owner && m.owner !== actor.owner) refuse("CONTROL_IN_USE");
    if (m.current || m.batch || m.queue.length) refuse("AGENT_BUSY");
    if (m.lifecycle !== "alive")
      refuse(m.lifecycle === "dead" ? "DEAD" : "NOT_JOINED");
    m.owner = `job:${task.input.job_id}`;
    m.renewed = Infinity;
    return { ...actor, owner: m.owner, identity: m.identity };
  }

  protected notify(
    m: FakeAgent,
    kind: AgentChange["kind"],
    actionId?: string
  ): void {
    if (m.owner)
      this.changes.push({
        agent: m.identity,
        owner: m.owner,
        kind,
        ...(actionId ? { actionId } : {}),
      });
  }

  /** Reports a hit on a player, as a mob would cause it. */
  hurt(agent: string): void {
    const m = this.agents.get(agent);
    if (m) this.notify(m, "damage");
  }

  private finish(m: FakeAgent, state: AgentAction["state"], reason = ""): void {
    const run = m.current;
    if (!run) return;
    m.current = undefined;
    run.result.state = state;
    run.result.reason = reason || null;
    run.result.elapsed_ticks = run.ticks;
    m.last = run.result;
    this.notify(m, "action", run.result.action_id);
  }

  private cancelAll(m: FakeAgent, reason: string): void {
    this.finish(m, "cancelled", reason);
    for (const { request_id } of m.queue.splice(0)) {
      const { result } = m.history.get(request_id!)!;
      Object.assign(result, { state: "cancelled", reason });
      this.notify(m, "action", result.action_id);
    }
    if (m.batch) {
      Object.assign(m.batch.result, { state: "cancelled", reason });
      this.notify(m, "action", m.batch.result.action_id);
      m.batch = undefined;
    }
  }

  private release(m: FakeAgent, owner: string): void {
    if (m.owner !== owner) return;
    this.cancelAll(m, "SESSION_CLOSED");
    m.owner = "";
  }

  /** Lets every player finish all that it does. */
  calm(): void {
    for (const m of this.agents.values()) this.advance(m, true);
  }

  /** Whether a player does something that no wait will end, or the script swallowed a task. */
  isStuck(): boolean {
    if (this.silenced) return true;
    return [...this.agents.values()].some(
      (m) => m.current && !this.isDue(m, m.current, false)
    );
  }

  /** Takes every player from its controller, as after 15 silent seconds. */
  expireLeases(): void {
    for (const m of this.agents.values()) {
      if (!m.owner || m.owner.startsWith("job:")) continue;
      this.cancelAll(m, "LEASE_EXPIRED");
      m.owner = "";
    }
  }

  private start(m: FakeAgent, input: AgentInput, queued = false): AgentAction {
    const id = input.request_id ?? refuse("REQUEST_ID_REQUIRED");
    const { wait_ms: _w, agent: _a, agent_id: _i, ...payload } = input;
    const signature = JSON.stringify(payload);
    const old = m.history.get(id);
    if (old && !queued) {
      if (old.signature !== signature) refuse("REQUEST_ID_CONFLICT");
      return old.result;
    }
    const { guard, action } = input;
    if (guard && (m.current || m.batch)) refuse("CONTROL_BUSY");
    const result: AgentAction = old?.result ?? {
      action_id: id,
      action,
      state: "queued",
      reason: null,
      elapsed_ticks: 0,
      evidence: {},
    };
    m.history.set(id, { signature, result });
    const urgent = ["stop", "leave", "remove"].includes(action);
    if ((m.current || m.batch) && !queued && !urgent) {
      if (m.queue.length >= 16) refuse("QUEUE_FULL");
      m.queue.push(input);
      return result;
    }
    if (urgent) this.cancelAll(m, "STOPPED");
    result.state = "running";
    if (action === "batch") {
      m.batch = { result, steps: [...input.steps!], results: [] };
      return result;
    }
    const { ms, reason, evidence } = this.planned(m, input);
    Object.assign(result.evidence, evidence);
    if (this.pace === "clock") m.clock = Date.now();
    m.current = {
      result,
      due: m.clock + ms,
      looks: 0,
      reason: reason ?? null,
      ticks: Math.ceil(ms / 50),
    };
    const stale =
      guard &&
      (guard.generation !== this.generation || guard.agent_id !== m.identity);
    const present = ["create", "join", "rename", "remove", "stop", "leave"];
    if (stale) this.finish(m, "failed", "STALE_OBSERVATION");
    else if (m.lifecycle !== "alive" && !present.includes(action))
      this.finish(
        m,
        "failed",
        m.lifecycle === "dead" && action !== "respawn" ? "DEAD" : "NOT_JOINED"
      );
    else if (ms === 0) {
      if (action === "create" || action === "join") {
        result.evidence["fresh_spawn"] = m.lifecycle === "absent";
        this.appear(m);
      } else if (action === "rename") {
        if (this.isTaken(input.name!, m))
          return (this.finish(m, "failed", "NAME_IN_USE"), result);
        m.name = input.name!;
      } else if (action === "leave" || action === "remove") this.vanish(m);
      else if (action === "appearance") m.appearance = input.appearance;
      if (action === "remove") this.agents.delete(m.identity);
      this.finish(m, reason ? "failed" : "completed", reason);
    } else if (input.yaw !== undefined) m.yaw = input.yaw;
    return result;
  }

  /** Decides about an action when it begins. */
  protected planned(_m: FakeAgent, input: AgentInput): Planned {
    return plan(input);
  }

  private isTaken(name: string, self?: FakeAgent): boolean {
    const key = name.toLowerCase();
    return [...this.agents.values()].some(
      (a) => a !== self && a.name.toLowerCase() === key
    );
  }

  private appear(m: FakeAgent): void {
    if (m.lifecycle !== "absent") return;
    m.lifecycle = "alive";
    this.players.push(
      makePlayer(m.playerName, {
        location: { x: 8.5, y: 64, z: 8.5 },
        rotation: { x: 10, y: 45 },
      })
    );
    this.roster.push({ name: m.playerName, here: true });
  }

  private vanish(m: FakeAgent): void {
    if (m.lifecycle === "absent") return;
    m.lifecycle = "absent";
    this.players = this.players.filter((p) => p.name !== m.playerName);
    this.roster.push({ name: m.playerName, here: false });
  }

  /** Whether an action may end now. `all` has everything end. */
  private isDue(m: FakeAgent, run: Running, all: boolean): boolean {
    if (all || run.over) return true;
    if (this.pace === "held" || run.looks < this.looksNeeded) return false;
    if (this.pace === "clock") return Date.now() >= run.due;
    for (const [id, until] of m.waits)
      if (until >= run.due && this.isOpen(m, id)) return true;
    return false;
  }

  private isOpen(m: FakeAgent, id: string): boolean {
    const state = m.history.get(id)?.result.state;
    return state === "queued" || state === "running";
  }

  /** Ends and begins whatever may end and begin now. */
  private advance(m: FakeAgent, all = false): void {
    for (;;) {
      if (m.current) {
        if (!this.isDue(m, m.current, all)) return;
        const { reason, due, over } = m.current;
        if (!over) m.clock = Math.max(m.clock, due);
        this.finish(m, reason ? "failed" : "completed", reason ?? "");
      } else if (m.batch) {
        const { batch } = m;
        const last = batch.results.at(-1);
        const failed = last && last.state !== "completed";
        if (failed || !batch.steps.length) {
          Object.assign(batch.result, {
            state: failed ? "failed" : "completed",
            reason: failed ? last.reason : null,
          });
          batch.result.evidence["steps"] = batch.results;
          m.last = batch.result;
          m.batch = undefined;
          this.notify(m, "action", batch.result.action_id);
        } else {
          const step = batch.steps.shift()!;
          const n = batch.results.length;
          const request_id = `${batch.result.action_id}:${n}`;
          batch.results.push(this.start(m, { ...step, request_id }, true));
        }
      } else if (m.queue.length) this.start(m, m.queue.shift()!, true);
      else return;
    }
  }

  /** Lets time pass for every player. Leases always go by the clock. */
  tickAgents(): void {
    const now = Date.now();
    for (const m of this.agents.values()) {
      if (m.owner && now - m.renewed > this.leaseMs) {
        this.cancelAll(m, "LEASE_EXPIRED");
        m.owner = "";
      }
      this.advance(m);
    }
  }

  protected snapshot(m: FakeAgent, action?: AgentAction): JsonObject {
    const here = m.lifecycle !== "absent";
    return structuredClone({
      agent_id: m.identity,
      identity: m.identity,
      name: m.name,
      appearance: (m.appearance ?? {}) as JsonObject,
      generation: this.generation,
      lifecycle: m.lifecycle,
      player_name: here ? m.playerName : null,
      display_name: here ? m.name : null,
      entity_id: here ? `-${m.identity.length}` : null,
      ...(here
        ? {
            position: { x: 8.5, y: 64, z: 8.5 },
            head_position: { x: 8.5, y: 65.62, z: 8.5 },
            rotation: { x: 10, y: m.yaw },
            dimension: this.dimension,
            health: 20,
          }
        : {}),
      action:
        action ??
        m.batch?.result ??
        m.current?.result ??
        m.last ??
        (null as never),
    }) as unknown as JsonObject;
  }

  dimension = "minecraft:overworld";

  private find(task: AgentTask): FakeAgent {
    const { input, access } = task;
    const m = input.agent_id
      ? this.agents.get(input.agent_id)
      : [...this.agents.values()].find(
          (a) => a.name.toLowerCase() === input.agent?.toLowerCase()
        );
    if (!m) return refuse("AGENT_NOT_FOUND");
    if (access?.role === "agent") {
      if (access.playerId) {
        if (m.identity !== access.playerId || m.gamemode !== "survival")
          refuse("PLAYER_MODE_UNAVAILABLE");
      } else if (m.principal !== access.principal)
        refuse("AGENT_ACCESS_DENIED");
    }
    return m;
  }

  private create(task: AgentTask): FakeAgent {
    const { input, access, profile } = task;
    const principal = access?.role === "agent" ? access.principal : undefined;
    const own = [...this.agents.values()].filter(
      (a) => a.principal === principal
    );
    if (principal && own.length >= (access?.maxAgents ?? 4))
      refuse("AGENT_QUOTA_EXCEEDED");
    if (this.isTaken(input.name!)) refuse("NAME_IN_USE");
    const m: FakeAgent = {
      identity: `agent_fake${++this.made}_a`,
      name: input.name!,
      playerName: input.name!,
      lifecycle: "absent",
      owner: task.owner,
      principal,
      gamemode: profile.gamemode,
      renewed: Date.now(),
      history: new Map(),
      queue: [],
      clock: 0,
      waits: new Map(),
      yaw: 45,
      createId: input.request_id,
      createSignature: JSON.stringify({ ...input, wait_ms: undefined }),
      appearance: input.appearance,
    };
    this.agents.set(m.identity, m);
    return m;
  }

  /** The answer to a task about a player, in the order of checks of the real pack. */
  private handle(task: AgentTask): Omit<TaskResult, "id"> {
    const ok = (statusMessage: string, data?: unknown) => ({
      statusCode: 0,
      statusMessage,
      ...(data === undefined ? {} : { data }),
    });
    if (task.generation !== this.generation) refuse("WORLD_RESTARTED");
    if (Date.now() > task.expires) refuse("REQUEST_EXPIRED");
    if (task.profile.mode === "off") refuse("AGENT_DISABLED");
    const { input, access, op } = task;
    if (op === "lease" && this.renewsAll) return ok("Lease renewed");
    if (access?.role === "agent") {
      const why = access.playerId
        ? playerPolicyError(input, access.playerId, op)
        : gameplayPolicyError(input);
      if (why) refuse(why);
    }
    if (input.action === "list")
      return ok("Named agents", {
        agents: [...this.agents.values()]
          .filter(
            (m) => access?.role !== "agent" || m.principal === access.principal
          )
          .map((m) => this.snapshot(m)),
      });
    let m: FakeAgent;
    if (input.action === "create") {
      const known = [...this.agents.values()].find(
        (a) => a.createId === input.request_id
      );
      if (known) {
        const signature = JSON.stringify({ ...input, wait_ms: undefined });
        if (known.createSignature !== signature) refuse("REQUEST_ID_CONFLICT");
        return ok("Existing create result", this.snapshot(known));
      }
      m = this.create(task);
    } else m = this.find(task);
    if (
      access?.role === "agent" &&
      input.action === "join" &&
      m.lifecycle === "absent"
    )
      refuse(
        "AGENT_RECOVERY_REQUIRED: ask an administrator to recover this absent character"
      );
    if (op === "protect" || op === "hunt") {
      if (m.owner !== task.owner) refuse("CONTROL_IN_USE");
      return ok(`${op} registered`, this.assigned(m, task));
    }
    if (op === "observe") {
      if (m.lifecycle === "absent") refuse("NOT_JOINED");
      return ok("Sampled character observation", this.observation(m, task));
    }
    if (op === "perception") {
      if (m.lifecycle === "absent") refuse("NOT_JOINED");
      return ok("Visible candidates", {
        entities: [
          { id: "-1", typeId: "minecraft:pig", x: 6.5, y: 64, z: 12.5 },
          {
            id: "-2",
            typeId: "minecraft:zombie",
            visual: { width: 0.6, height: 1.9, yaw: 200 },
            x: 4.25,
            y: 64,
            z: 11.75,
            name: "Zed",
          },
        ],
      });
    }
    if (input.action === "inventory")
      return ok("Inventory", { agent_id: m.identity, slots: [] });
    if (op === "cancel") {
      if (m.owner !== task.owner) refuse("CONTROL_IN_USE");
      const id = input.action_id;
      if (m.current?.result.action_id === id)
        this.finish(m, "cancelled", "REQUEST_CANCELLED");
      m.queue = m.queue.filter((q) => q.request_id !== id);
      return ok("Cancellation requested", this.snapshot(m));
    }
    if (op === "delegate") {
      const to = task.delegate_owner!;
      if (m.owner && m.owner !== task.owner && m.owner !== to)
        refuse("CONTROL_IN_USE");
      m.owner = to;
      m.renewed = Date.now();
      return ok("Control delegated", this.snapshot(m));
    }
    if (op === "release") {
      this.release(m, task.owner);
      return ok("Control released", this.snapshot(m));
    }
    if (op === "lease") {
      this.renewals.push({ agent: m.identity, at: Date.now() });
      if (m.owner !== task.owner) refuse("CONTROL_IN_USE");
      m.renewed = Date.now();
      return ok("Lease renewed", this.snapshot(m));
    }
    let action: AgentAction | undefined;
    if (reading.includes(input.action)) {
      if (input.action_id) {
        action =
          m.history.get(input.action_id)?.result ?? refuse("ACTION_EXPIRED");
        if (m.current) m.current.looks++;
      }
    } else {
      if (m.owner && m.owner !== task.owner) refuse("CONTROL_IN_USE");
      m.owner = task.owner;
      m.renewed = Date.now();
      if (input.request_id)
        m.waits.set(
          input.request_id,
          m.clock + (input.wait_ms ?? this.usualWait)
        );
      action = this.start(m, input);
    }
    const failed = action?.state === "failed" || action?.state === "cancelled";
    return {
      statusCode: failed ? -1 : 0,
      statusMessage: failed ? (action!.reason ?? action!.state) : "Agent state",
      data: this.snapshot(m, action),
    };
  }

  /** The answer to a standing order. */
  protected assigned(_m: FakeAgent, _task: AgentTask): unknown {
    return { registration: "r" };
  }

  protected observation(m: FakeAgent, task: AgentTask): unknown {
    const rays: number[] = [];
    // Hills under a sky, with some glass.
    for (let j = 0; j < 27; j++)
      for (let i = 0; i < 48; i++) {
        const near = 3 + ((i * 7 + j * 3) % 90) / 10;
        rays.push(
          ...(j < 8 + (i % 5)
            ? [0, 0, 0, 0, 0, 0]
            : [
                1 + ((i >> 3) % 3),
                (j % 6) | (i % 11 === 0 ? 8 : 0),
                i - 20,
                63 - (j >> 4),
                j,
                Math.round(near * 10),
              ])
        );
      }
    return {
      generation: this.generation,
      tick: 4242,
      captured_at: 1_700_000_000_000,
      self: this.snapshot(m),
      camera: {
        eye: { x: 8.5, y: 65.62, z: 8.5 },
        yaw: m.yaw,
        pitch: 10.5,
        fov: 80,
        maxDistance: 16,
      },
      blocks: [],
      visible: [
        {
          entity_id: "-1",
          type: "pig",
          position: { x: 6.5, y: 64, z: 12.5 },
          distance: 4.7,
          bearing: 3,
        },
        {
          entity_id: "-2",
          type: "zombie",
          name: "Zed",
          position: { x: 4.25, y: 64, z: 11.75 },
          distance: 5.6,
          bearing: -8.5,
        },
      ],
      inventory: { selected_slot: 0, slots: [] },
      sampling: { rays: 9, profile: task.observation_profile ?? "full" },
      ...(task.observation_profile === "glance"
        ? {
            glance: {
              palette: [
                "minecraft:grass_block",
                "minecraft:stone",
                "minecraft:oak_log",
              ],
              rays,
              stride: 6,
            },
          }
        : {}),
    };
  }

  override executeTask(task: Task): TaskResult {
    if (task.type === "blockQueryOp" && task.op === "view")
      return this.view(task);
    if (task.type !== "agentOp") return super.executeTask(task);
    try {
      return { id: task.id, ...this.handle(task) };
    } catch (error) {
      const statusMessage = (error as Error).message;
      return { id: task.id, statusCode: -1, statusMessage };
    }
  }

  /** A flat field with a wall, as the pack casts it. */
  private view(task: Extract<Task, { type: "blockQueryOp" }>): TaskResult {
    const rays: number[] = [];
    for (let j = task.rowStart!; j < task.rowEnd!; j++)
      for (let i = 0; i < task.width!; i++)
        if (j * 2 < task.height!) rays.push(-1);
        else rays.push(1 + (i % 2), 0, i, 63, j, 30 + ((i + j) % 200));
    const data = {
      palette: ["minecraft:stone", "minecraft:dirt"],
      rays,
      stride: 6,
      rowStart: task.rowStart!,
      rowEnd: task.rowEnd!,
    };
    return { id: task.id, statusCode: 0, statusMessage: "", data };
  }
}

/** A pack whose world has managed players, and which reports what happens to them. */
export class AgentPack extends Pack {
  declare readonly world: AgentWorld;
  private reports: Promise<unknown> = Promise.resolve();

  protected override tick(): void {
    // While the pack works on tasks, no time passes for its players.
    if (!this.busy) this.world?.tickAgents();
    super.tick();
    if (!this.registered || !this.world) return;
    const changes = this.world.changes.splice(0) as unknown as JsonObject[];
    const { agentEvents } = this.setup.capabilities ?? {};
    // As in main.ts: a bridge that understands no reports gets none.
    if (changes.length && agentEvents !== false && this.token)
      if (this.accepted?.agentEvents !== false)
        this.queue("/api/agent-events", { changes, jobs: [] });
    for (const { name, here } of this.world.roster.splice(0))
      this.queue("/api/event", {
        type: here ? "playerJoin" : "playerLeave",
        playerName: name,
        rosterRevision: ++this.rosterRevision,
        ...(here
          ? {
              player: {
                name,
                rawName: name,
                uniqueId: `uid-${name}`,
                isLocalPlayer: false,
                isValid: true,
                isLoaded: true,
              },
            }
          : {}),
      });
  }

  private queue(path: string, body: JsonObject): void {
    this.reports = this.reports
      .then(() => this.post(path, body))
      .catch(() => null);
  }

  override async settle(): Promise<void> {
    // A job that ends sooner on one side would free its player during the next call there.
    for (
      let i = 0;
      this.world.finishesJobs && this.world.jobs.workload().bufferedOperations;
      i++
    ) {
      assert(i < 2000, "a job did not finish");
      await Bun.sleep(5);
    }
    await Bun.sleep(12);
    await this.reports;
    await super.settle();
  }

  /**
   * Waits until a call can get no further by itself: see {@link AgentWorld.isStuck}. A call that has
   * sent nothing for a while waits for something else.
   */
  async stuck(isOver: () => boolean): Promise<void> {
    const isWaiting = () => {
      const last = this.seen.at(-1);
      if (this.busy || !last) return false;
      return this.world.isStuck() || Date.now() - last.at > 600;
    };
    while (!isOver() && !isWaiting()) await Bun.sleep(2);
  }

  /** Starts the world again: its players are gone, and so is everything that ran. */
  async restartWorld(generation: string): Promise<void> {
    this.world.restart(generation);
    this.generation = generation;
    await this.drop();
  }
}
