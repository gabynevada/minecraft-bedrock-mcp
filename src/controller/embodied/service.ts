import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentContext, type AgentContext } from "../../agent/context.js";
import type { AgentSnapshot } from "../../agent/protocol.js";
import type { AgentService } from "../../agent/service.js";
import type { EmbodiedInput } from "../../tools/core/embodied-agent.js";
import type { ToolCallResult } from "../../types.js";
import type { DecisionProvider } from "../jev.js";
import { bindPlayer } from "./binding.js";
import { EmbodiedAgentController } from "./controller.js";
import { hostedMemory } from "./memory.js";
import { RunPause } from "./pause.js";
import type { Plan } from "./skills.js";

type Report = Awaited<ReturnType<EmbodiedAgentController["run"]>>;
interface Worker {
  controller: EmbodiedAgentController;
  abort: AbortController;
  pause: RunPause;
  done: Promise<void>;
}
interface Entry {
  agent_id: string;
  name: string;
  run_id: string;
  started_at: number;
  plan: Plan;
  state: "running" | "paused" | "stopped" | Report["state"];
  worker?: Worker;
  result?: Report;
}
const fail = (message: string): ToolCallResult => ({ success: false, message });
const noModel: DecisionProvider = {
  async choose() {
    throw new Error("TYPESAFE_API_KEY_REQUIRED");
  },
};

function status({ worker, ...entry }: Entry) {
  return structuredClone({ ...entry, ...worker?.controller.progress });
}
const ok = (data: unknown): ToolCallResult => ({ success: true, data });

/** The bridge owns runs, independent of HTTP controller expiry. Only the
 * supervisor may create/remove characters or transfer their native leases. */
export class EmbodiedService {
  private readonly entries = new Map<string, Entry>();
  private readonly changing = new Set<string>();
  private readonly pending = new Set<Promise<ToolCallResult>>();
  private readonly requests = new Map<
    string,
    {
      fingerprint: string;
      response: Promise<ToolCallResult>;
      expires: number;
    }
  >();
  private stopping = false;

  constructor(
    private readonly agents: AgentService,
    private readonly provider?: DecisionProvider,
    private readonly directory = process.env["JEV_MEMORY_DIR"] ||
      join(homedir(), ".bedrock-mcp", "players")
  ) {}

  async execute(input: EmbodiedInput): Promise<ToolCallResult> {
    const caller = agentContext.getStore();
    if (
      !caller?.initialized ||
      caller.closed ||
      caller.sequence ||
      caller.access?.role !== "admin" ||
      caller.access.playerId
    )
      return fail("ADMIN_REQUIRED");
    if (this.stopping) return fail("SERVER_STOPPING");
    if (input.action === "list")
      return ok({ agents: [...this.entries.values()].map(status) });
    if (input.action === "status") {
      const entry = this.entries.get(input.agent_id);
      return entry ? ok(status(entry)) : fail("EMBODIED_AGENT_NOT_FOUND");
    }
    // A slow observer must not block a stop or hold the mutation lock.
    if (input.action === "observe") {
      if (!this.entries.has(input.agent_id))
        return fail("EMBODIED_AGENT_NOT_FOUND");
      const binding = bindPlayer(this.agents, input.agent_id);
      try {
        return ok(
          await binding.client.observe(
            caller.signal ?? AbortSignal.timeout(15000)
          )
        );
      } catch {
        return fail("OBSERVATION_UNAVAILABLE");
      } finally {
        await binding.close();
      }
    }
    if ("plan" in input && input.plan.max_model_calls && !this.provider)
      return fail("TYPESAFE_API_KEY_REQUIRED");
    if (caller.signal?.aborted) return fail("REQUEST_CANCELLED");

    // Coalesce concurrent retries before provisioning or charging a new run.
    const id = "request_id" in input && input.request_id;
    const fingerprint = JSON.stringify(input);
    if (id) {
      for (const [key, request] of this.requests)
        if (request.expires <= Date.now()) this.requests.delete(key);
      const old = this.requests.get(id);
      if (old)
        return old.fingerprint === fingerprint
          ? old.response
          : fail("REQUEST_ID_CONFLICT");
      if (this.requests.size >= 1024) return fail("REQUEST_CAPACITY");
    }
    const response = agentContext
      .run(
        {
          ...caller,
          signal: undefined,
        },
        () =>
          input.action === "create"
            ? this.create(input.name, input.plan, caller)
            : this.change(input)
      )
      .catch(() => fail("EMBODIED_OPERATION_UNAVAILABLE"));
    this.pending.add(response);
    if (id) this.requests.set(id, { fingerprint, response, expires: Infinity });
    try {
      return await response;
    } finally {
      this.pending.delete(response);
      if (id) this.requests.get(id)!.expires = Date.now() + 600000;
    }
  }

  private async create(name: string, plan: Plan, caller: AgentContext) {
    const error = this.agents.playerProvisioningError(caller);
    if (error) return fail(error);
    // Closing a temporary controller must never release the admin's other players.
    const provision: AgentContext = {
      controllerKey: randomUUID(),
      agentId: caller.agentId,
      initialized: true,
      closed: false,
      access: { role: "admin", principal: "admin" },
      ...(caller.worldSignal ? { worldSignal: caller.worldSignal } : {}),
    };
    this.agents.opened(provision);
    return agentContext.run(provision, async () => {
      try {
        const created = await this.agents.execute({ action: "create", name });
        const agent_id = (created.data as AgentSnapshot | undefined)?.agent_id;
        if (!created.success) return created;
        if (!agent_id) return fail("MISSING_AGENT_ID");
        const started = await this.change({
          action: "start",
          agent_id,
          plan,
        });
        // Retain a successfully provisioned character for recovery by ID.
        return started.success
          ? started
          : { ...started, data: { agent_id, name, created: true } };
      } finally {
        await this.agents.closed(provision);
      }
    });
  }

  private async change(
    input: Exclude<EmbodiedInput, { action: "list" | "create" }>
  ): Promise<ToolCallResult> {
    const id = input.agent_id;
    if (this.changing.has(id)) return fail("EMBODIED_AGENT_BUSY");
    this.changing.add(id);
    try {
      const entry = this.entries.get(id);
      if (input.action === "start") {
        if (entry?.worker) return fail("ALREADY_RUNNING");
        return await this.launch(id, input.plan);
      }
      if (!entry) return fail("EMBODIED_AGENT_NOT_FOUND");
      const worker = entry.worker;
      if (input.action === "pause" || input.action === "resume") {
        if (!worker) return fail("NOT_RUNNING");
        if (input.action === "pause") await worker.pause.pause();
        else worker.pause.resume();
        if (!worker.controller.progress) await worker.done;
        else entry.state = input.action === "pause" ? "paused" : "running";
        return ok(status(entry));
      }
      if (
        input.action !== "objective" &&
        input.action !== "intent" &&
        input.action !== "stop" &&
        input.action !== "remove"
      )
        return fail("INVALID_INPUT");
      if (worker) {
        worker.abort.abort();
        await worker.done;
      }
      if (input.action === "objective" || input.action === "intent")
        return await this.launch(id, input.plan);
      if (input.action === "remove") {
        const removed = await this.agents.execute({
          action: "remove",
          agent_id: id,
        });
        if (!removed.success) return removed;
        this.entries.delete(id);
        const cleared = await hostedMemory(this.directory, id)
          .remove()
          .then(
            () => true,
            () => false
          );
        return ok({ agent_id: id, removed: true, memory_removed: cleared });
      }
      return ok(status(entry));
    } finally {
      this.changing.delete(id);
    }
  }

  private async launch(id: string, plan: Plan): Promise<ToolCallResult> {
    const binding = bindPlayer(this.agents, id);
    let launched = false;
    try {
      const store = hostedMemory(this.directory, id);
      const memory = await store.load();
      if (memory.episodes[memory.episodes.length - 1]?.result === "unknown")
        return fail("RESULT_UNKNOWN");
      const world = agentContext.getStore()?.worldSignal;
      // Check the restricted projection before transferring a native lease.
      const { view } = await binding.client.observe(
        world ?? AbortSignal.timeout(15000)
      );
      if (view.lifecycle !== "alive") return fail("CHARACTER_NOT_ALIVE");
      const handoff = await binding.claim();
      if (!handoff.success) return handoff;
      if (this.stopping || world?.aborted) return fail("SESSION_CLOSED");
      const controller = new EmbodiedAgentController(
        binding.client,
        this.provider ?? noModel,
        store
      );
      const abort = new AbortController();
      const pause = new RunPause();
      const entry: Entry = {
        agent_id: id,
        name: view.name,
        run_id: randomUUID(),
        started_at: Date.now(),
        plan,
        state: "running",
      };
      const signal = world
        ? AbortSignal.any([world, abort.signal])
        : abort.signal;
      // Do not retain the initiating administrator's ambient authority.
      const done = agentContext.exit(async () => {
        const report = await controller
          .run(plan, signal, pause)
          .catch(() => undefined);
        await binding.close();
        delete entry.worker;
        if (report) {
          entry.result = report;
          entry.state = report.state === "cancelled" ? "stopped" : report.state;
        } else entry.state = "needs_plan";
      });
      entry.worker = { controller, abort, pause, done };
      this.entries.set(id, entry);
      launched = true;
      // The pack has a 64-character cap. Old records can remain if an
      // administrator deletes a player outside this tool.
      if (this.entries.size > 64)
        for (const [key, previous] of this.entries)
          if (!previous.worker && !this.changing.has(key)) {
            this.entries.delete(key);
            break;
          }
      return ok(status(entry));
    } catch (error) {
      return fail(
        error instanceof Error && error.message === "PLAYER_MEMORY_UNREADABLE"
          ? error.message
          : "PLAYER_UNAVAILABLE"
      );
    } finally {
      if (!launched) await binding.close();
    }
  }

  async stop() {
    this.stopping = true;
    for (const entry of this.entries.values()) entry.worker?.abort.abort();
    await Promise.all(this.pending);
    await Promise.all(
      [...this.entries.values()].flatMap((entry) =>
        entry.worker ? [entry.worker.done] : []
      )
    );
  }
}
