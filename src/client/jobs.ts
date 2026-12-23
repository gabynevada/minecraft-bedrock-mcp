import { sdkEnvelope } from "./mcp-result.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/client";
import { operationBytes, UPLOAD_PAGE_BYTES } from "../jobs/protocol.js";
import type {
  BuildCell,
  BuildPattern,
  JobInput,
  JobOperation,
  JobReceipt,
  JobSummary,
} from "../jobs/protocol.js";
export type {
  BuildCell,
  BuildMetrics,
  JobOperation,
  JobSummary,
} from "../jobs/protocol.js";
export class JobError extends Error {}
/** About 45 seconds of retries. If Bedrock looks up the bridge's hostname while
 * its container is restarting, it caches the failure for 30 seconds and the pack
 * cannot reconnect until then. The job keeps its place in the pack meanwhile. */
const RECONNECT_ATTEMPTS = 25;
/** Actions on a job the pack already holds. Starting work still fails fast. */
const RESUMABLE = new Set<JobInput["action"]>([
  "append",
  "seal",
  "cancel",
  "status",
  "results",
]);
export class JobsClient {
  constructor(
    private sdk: Pick<Client, "callTool"> &
      Partial<Pick<Client, "readResource">>,
    private pause: typeof delay = delay
  ) {}
  async call<T>(input: JobInput, signal?: AbortSignal): Promise<T> {
    // A restarted bridge can accept MCP before the pack registers again.
    // Give read-only recovery a full heartbeat without extending mutation retries.
    const maxAttempts =
      input.action === "status" || input.action === "results" ? 12 : 5;
    let attempts = 0;
    let undelivered = 0;
    for (;;) {
      signal?.throwIfAborted();
      let result;
      try {
        result = await this.sdk.callTool(
          {
            name: "jobs",
            arguments: input as unknown as Record<string, unknown>,
          },
          signal ? { signal } : undefined
        );
      } catch (e) {
        signal?.throwIfAborted();
        if (++attempts >= maxAttempts) throw e;
        await this.pause(Math.min(2000, 200 * 2 ** attempts), undefined, {
          signal,
        });
        continue;
      }
      const body = result.structuredContent
        ? await sdkEnvelope(this.sdk, result, "jobs", signal)
        : undefined;
      if (!body || body.success !== true) {
        if (
          RESUMABLE.has(input.action) &&
          body?.code === "PACK_NOT_CONNECTED" &&
          body.outcome === "not_started" &&
          ++undelivered < RECONNECT_ATTEMPTS
        ) {
          // The bridge answered and confirms it never delivered this request,
          // so a later connection failure gets its own full set of attempts.
          attempts = 0;
          await this.pause(Math.min(2000, 200 * 2 ** undelivered), undefined, {
            signal,
          });
          continue;
        }
        if (
          body?.message?.startsWith("JOB_TRANSPORT_UNAVAILABLE") &&
          !(result.structuredContent as { delivery?: unknown } | undefined)
            ?.delivery &&
          ++attempts < maxAttempts
        ) {
          await this.pause(Math.min(2000, 200 * 2 ** attempts), undefined, {
            signal,
          });
          continue;
        }
        const details = Array.isArray(result.content)
          ? result.content
              .filter((x) => x.type === "text")
              .map((x) => x.text)
              .join("\n")
          : "";
        throw new JobError(
          body?.message ?? (details || "Invalid jobs response")
        );
      }
      const data = body.data as
        | (Partial<JobSummary> & {
            server_time?: number;
            results?: JobReceipt[];
            truncated?: boolean;
          })
        | undefined;
      if (
        result.isError ||
        !data ||
        typeof data.generation !== "string" ||
        (input.action === "capabilities"
          ? !Number.isSafeInteger(data.server_time)
          : !data.job_id ||
            data.job_id !== input.job_id ||
            data.generation !== input.generation ||
            !["completed", "failed", "running", "cancelled", "open"].includes(
              data.state ?? ""
            ) ||
            (input.action === "results" &&
              (!Array.isArray(data.results) ||
                typeof data.truncated !== "boolean")))
      )
        throw new JobError("Invalid jobs response for " + input.action);
      return data as T;
    }
  }
  async create(
    options: Pick<JobInput, "kind" | "agent" | "agent_id" | "on_error">
  ): Promise<MinecraftJob> {
    return this.start({ action: "create", ...options });
  }
  /** Submit an ordered physical build. Save the returned key before waiting. */
  async blueprint(
    selector: ({ agent: string } | { agent_id: string }) &
      Pick<JobInput, "on_error" | "wait_ms">,
    blocks: BuildCell[] | BuildPattern
  ): Promise<MinecraftJob> {
    return this.start({ action: "blueprint", ...selector, blocks });
  }
  private async start(input: JobInput): Promise<MinecraftJob> {
    const cap = await this.call<{ generation: string; server_time: number }>({
      action: "capabilities",
    });
    const key = {
      job_id: `${cap.server_time}_${randomUUID()}`,
      generation: cap.generation,
    };
    const state = await this.call<JobSummary>({
      ...input,
      ...key,
    });
    return new MinecraftJob(this, state);
  }
  async resume(key: {
    job_id: string;
    generation: string;
  }): Promise<MinecraftJob> {
    return new MinecraftJob(
      this,
      await this.call<JobSummary>({ action: "status", ...key })
    );
  }
}
export class MinecraftJob {
  constructor(
    private client: JobsClient,
    public summary: JobSummary
  ) {}
  get key() {
    return { job_id: this.summary.job_id, generation: this.summary.generation };
  }
  private async call(
    action: JobInput["action"],
    extra: Partial<JobInput> = {},
    signal?: AbortSignal
  ) {
    this.summary = await this.client.call<JobSummary>(
      {
        action,
        ...this.key,
        ...extra,
      },
      signal
    );
    return this.summary;
  }
  status() {
    return this.call("status");
  }
  seal() {
    return this.call("seal");
  }
  cancel() {
    return this.call("cancel");
  }
  results(after = -1) {
    return this.client.call<
      JobSummary & { results: JobReceipt[]; truncated: boolean }
    >({ action: "results", ...this.key, after });
  }
  /** A single writer owns the append sequence. Retrying this upload never re-executes it. */
  async append(operations: JobOperation[]): Promise<JobSummary> {
    const sequence = this.summary.next_sequence;
    for (;;) {
      try {
        return await this.call("append", { sequence, operations });
      } catch (e) {
        if (!(e instanceof JobError) || e.message !== "BACKPRESSURE") throw e;
        await delay(100);
        await this.status();
        if (["failed", "cancelled", "completed"].includes(this.summary.state))
          throw new JobError(`Job ${this.summary.state}`);
      }
    }
  }
  async write(
    source: Iterable<JobOperation> | AsyncIterable<JobOperation>,
    options: { batchSize?: number; maxBufferedBatches?: number } = {}
  ): Promise<void> {
    const size =
      options.batchSize ?? (this.summary.kind === "agent" ? 64 : 512);
    const buffers = options.maxBufferedBatches ?? 4;
    if (
      !Number.isInteger(size) ||
      size < 1 ||
      size > 1024 ||
      !Number.isInteger(buffers) ||
      buffers < 1 ||
      size * buffers > 4096
    )
      throw new Error(
        "batchSize 1..1024; maxBufferedBatches >=1; product <=4096"
      );
    let page: JobOperation[] = [];
    let bytes = 0;
    const flush = async () => {
      if (!page.length) return;
      while (this.summary.buffered + page.length > size * buffers) {
        await delay(100);
        await this.status();
        if (["failed", "cancelled", "completed"].includes(this.summary.state))
          throw new JobError(`Job ${this.summary.state}`);
      }
      await this.append(page);
      page = [];
      bytes = 0;
    };
    for await (const operation of source) {
      const length = operationBytes(operation);
      if (length > UPLOAD_PAGE_BYTES)
        throw new Error("Operation exceeds upload page byte limit");
      if (page.length >= size || bytes + length > UPLOAD_PAGE_BYTES)
        await flush();
      page.push(operation);
      bytes += length;
    }
    await flush();
  }
  async wait(
    options: {
      pollMs?: number;
      signal?: AbortSignal;
      onProgress?: (s: JobSummary) => void;
    } = {}
  ): Promise<JobSummary> {
    for (;;) {
      options.signal?.throwIfAborted();
      const events =
        options.pollMs === undefined &&
        this.summary.completion_events &&
        this.summary.sealed &&
        this.summary.state === "running";
      const s = await this.call(
        "status",
        events ? { wait_ms: 1000 } : {},
        options.signal
      );
      options.signal?.throwIfAborted();
      options.onProgress?.(s);
      if (["completed", "failed", "cancelled"].includes(s.state)) return s;
      if (!events)
        await delay(options.pollMs ?? 250, undefined, {
          signal: options.signal,
        });
    }
  }
}
/** Opt-in compression of consecutive matching X-adjacent set operations. */
export function* coalesceSets(
  source: Iterable<JobOperation>
): Generator<JobOperation> {
  let run: Extract<JobOperation, { type: "set" }> | undefined;
  let end = 0;
  const flush = (): JobOperation =>
    end === run!.position.x
      ? run!
      : {
          type: "fill",
          from: run!.position,
          to: { ...run!.position, x: end },
          block: run!.block,
          ...(run!.states ? { states: run!.states } : {}),
        };
  for (const op of source) {
    if (
      run &&
      op.type === "set" &&
      op.position.x === end + 1 &&
      op.position.y === run.position.y &&
      op.position.z === run.position.z &&
      op.block === run.block &&
      JSON.stringify(op.states) === JSON.stringify(run.states) &&
      end - run.position.x < 4095
    ) {
      end++;
      continue;
    }
    if (run) {
      yield flush();
      run = undefined;
    }
    if (op.type === "set") {
      run = op;
      end = op.position.x;
    } else yield op;
  }
  if (run) yield flush();
}
