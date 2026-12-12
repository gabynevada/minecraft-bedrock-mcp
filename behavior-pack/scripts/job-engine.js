// Generated from src/jobs/engine.ts by scripts/sync-pack-sources.mjs. Do not edit.
import { JOB_LIMITS as L, operationBytes, SUBMIT_LIMIT, UPLOAD_PAGE_BYTES, } from "./job-protocol.js";
/** Pure pack-resident scheduler. No promises or transport lifetime owns a job. */
export class JobEngine {
    prune(now) {
        for (const [id, job] of this.history) {
            if (now - job.ended <= L.retentionMs)
                break;
            this.history.delete(id);
        }
        for (const [id, expires] of this.recentIds) {
            if (now <= expires)
                break;
            this.recentIds.delete(id);
        }
    }
    constructor(generation, runtime, now = Date.now) {
        this.generation = generation;
        this.runtime = runtime;
        this.now = now;
        this.active = new Map();
        this.history = new Map();
        // Preserve replay protection even when rapid completions displace receipts.
        // IDs are admitted in server-time order, with a fixed worst-case lifetime.
        this.recentIds = new Map();
        this.rotation = 0;
    }
    terminal(j) {
        return ["completed", "failed", "cancelled"].includes(j.state);
    }
    summary(j) {
        return {
            job_id: j.id,
            ...(j.build
                ? {
                    build: {
                        ...j.build,
                        distance: Math.round(j.build.distance * 100) / 100,
                    },
                }
                : {}),
            generation: this.generation,
            kind: j.kind,
            state: j.state,
            sealed: j.sealed,
            accepted: j.accepted,
            completed: j.completed,
            succeeded: j.succeeded,
            failed: j.failed,
            skipped: this.terminal(j) ? j.accepted - j.completed : 0,
            next_sequence: j.sequence,
            buffered: j.queue.length,
            available: L.buffered - j.queue.length,
            available_bytes: L.bytes - j.bytes,
            elapsed_ms: (j.ended ?? this.now()) - j.created,
            failures: j.failures,
            ...(j.reason ? { reason: j.reason } : {}),
        };
    }
    end(j, state, reason) {
        if (this.terminal(j))
            return;
        const cancelled = j.current?.cancel();
        if (cancelled && j.queue.length)
            this.record(j, cancelled);
        j.current = undefined;
        this.runtime.release(j.context);
        j.state = state;
        j.ended = this.now();
        if (reason)
            j.reason = reason;
        j.queue = [];
        j.bytes = 0;
        j.context = undefined;
        this.active.delete(j.id);
        this.history.set(j.id, j);
        if (this.history.size > L.retained)
            this.history.delete(this.history.keys().next().value);
        this.runtime.completed?.(j.id, j.scope);
    }
    record(j, result) {
        const entry = j.queue.shift();
        j.bytes -= entry.bytes;
        if (result.build) {
            if (!j.build)
                j.build = { ...result.build };
            else
                for (const key of Object.keys(result.build))
                    j.build[key] += result.build[key];
        }
        j.results.push({ ...result, index: j.completed++ });
        if (j.results.length > L.results)
            j.results.shift();
        if (result.success)
            j.succeeded++;
        else {
            j.failed++;
            if (j.failures.length < 50)
                j.failures.push({ ...result, index: j.completed - 1 });
        }
    }
    handle(task) {
        try {
            return { success: true, data: this.dispatch(task) };
        }
        catch (e) {
            return {
                success: false,
                message: e instanceof Error ? e.message : String(e),
            };
        }
    }
    dispatch(task) {
        const a = task.input;
        if (a.action === "capabilities")
            return {
                generation: this.generation,
                server_time: this.now(),
                limits: L,
                submit_commands: true,
                blueprint: { max_blocks: SUBMIT_LIMIT, resume: "verify_and_skip" },
            };
        if (a.generation !== this.generation)
            throw new Error("WORLD_RESTARTED: outcome unknown; do not replay mutations");
        if (!a.job_id)
            throw new Error("JOB_ID_REQUIRED");
        const now = this.now();
        this.prune(now);
        let j = this.active.get(a.job_id) ?? this.history.get(a.job_id);
        if (j && j.scope !== task.scope)
            throw new Error("JOB_NOT_FOUND");
        const blueprint = a.action === "blueprint";
        if (a.action === "create" || a.action === "submit" || blueprint) {
            if (blueprint &&
                (a.kind !== "agent" ||
                    !task.hash ||
                    !a.operations?.length ||
                    a.operations.length > SUBMIT_LIMIT ||
                    a.operations.some((op) => op.type !== "build")))
                throw new Error("INVALID_BLUEPRINT");
            const submit = a.action === "submit";
            if (submit &&
                (!task.hash ||
                    a.kind !== "commands" ||
                    !task.scope.startsWith("admin:") ||
                    !a.operations?.length ||
                    a.operations.length > SUBMIT_LIMIT ||
                    a.operations.some((op) => op.type !== "command" ||
                        typeof op.command !== "string" ||
                        op.command.length > L.commandCharacters)))
                throw new Error("INVALID_SUBMISSION");
            const signature = JSON.stringify([
                a.kind,
                a.agent,
                a.agent_id,
                a.on_error ?? "stop",
                submit || blueprint ? task.hash : null,
            ]);
            if (j) {
                if (j.signature !== signature)
                    throw new Error("JOB_ID_CONFLICT");
                return this.summary(j);
            }
            // IDs include creation time: forgotten IDs can never be recreated/replayed.
            const born = Number(a.job_id.split("_")[0]);
            if (!/^\d{13}_[a-zA-Z0-9-]{8,64}$/.test(a.job_id) ||
                now - born > L.createWindowMs ||
                born > now + L.clockSkewMs ||
                this.recentIds.has(a.job_id))
                throw new Error("JOB_ID_EXPIRED");
            if (this.active.size >= L.active || this.recentIds.size >= L.recentIds)
                throw new Error("JOB_CAPACITY");
            if (task.scope.startsWith("agent:") &&
                [...this.active.values()].filter((job) => job.scope === task.scope)
                    .length >= L.perAgentPrincipal)
                throw new Error("JOB_PRINCIPAL_CAPACITY");
            // Validate the complete page before acquiring a slot or executing any prefix.
            const queue = submit || blueprint
                ? a.operations.map((op) => ({ op, bytes: operationBytes(op) }))
                : [];
            const bytes = queue.reduce((total, entry) => total + entry.bytes, 0);
            if (bytes > UPLOAD_PAGE_BYTES)
                throw new Error("APPEND_BYTES_LIMIT");
            const context = this.runtime.acquire(task);
            j = {
                id: a.job_id,
                scope: task.scope,
                kind: a.kind,
                signature,
                state: "open",
                sealed: submit || blueprint,
                stop: a.on_error !== "continue",
                accepted: queue.length,
                completed: 0,
                succeeded: 0,
                failed: 0,
                sequence: submit || blueprint ? 1 : 0,
                bytes,
                queue,
                receipts: submit || blueprint ? new Map([[0, task.hash]]) : new Map(),
                results: [],
                failures: [],
                context,
                created: this.now(),
                emptySince: this.now(),
            };
            this.active.set(j.id, j);
            this.recentIds.set(j.id, now + L.createWindowMs + L.clockSkewMs);
            const transferred = this.runtime.transferredAgent?.(context);
            return transferred
                ? { ...this.summary(j), transferred_agent_id: transferred }
                : this.summary(j);
        }
        if (!j)
            throw new Error("JOB_NOT_FOUND: expired or lost; outcome unknown, do not replay");
        if (a.action === "append") {
            const seq = a.sequence;
            if (!Number.isSafeInteger(seq) || seq < 0 || !task.hash)
                throw new Error("INVALID_APPEND");
            if (seq < j.sequence) {
                if (!j.receipts.has(seq))
                    throw new Error("APPEND_RECEIPT_EXPIRED");
                if (j.receipts.get(seq) !== task.hash)
                    throw new Error("APPEND_CONFLICT");
                return this.summary(j);
            }
            if (seq !== j.sequence)
                throw new Error("APPEND_OUT_OF_ORDER");
            if (j.sealed || this.terminal(j))
                throw new Error("JOB_CLOSED");
            const ops = a.operations ?? [];
            if (!ops.length || ops.length > L.append)
                throw new Error("APPEND_LIMIT");
            if (j.accepted + ops.length > L.operations)
                throw new Error("JOB_OPERATION_LIMIT");
            if (ops.some((op) => (op.type === "agent" || op.type === "build") !==
                (j.kind === "agent")))
                throw new Error("OPERATION_FORBIDDEN");
            const entries = ops.map((op) => ({
                op,
                bytes: operationBytes(op),
            }));
            const bytes = entries.reduce((n, x) => n + x.bytes, 0);
            if (bytes > L.bytes)
                throw new Error("APPEND_BYTES_LIMIT");
            if (j.queue.length + ops.length > L.buffered || j.bytes + bytes > L.bytes)
                throw new Error("BACKPRESSURE");
            j.queue.push(...entries);
            j.bytes += bytes;
            j.accepted += ops.length;
            j.receipts.set(seq, task.hash);
            j.sequence++;
            if (j.receipts.size > L.receipts)
                j.receipts.delete(j.receipts.keys().next().value);
        }
        else if (a.action === "seal") {
            j.sealed = true;
        }
        else if (a.action === "cancel")
            this.end(j, "cancelled", "CANCELLED");
        else if (a.action === "results") {
            const after = a.after ?? -1;
            return {
                ...this.summary(j),
                results: j.results.filter((r) => r.index > after),
                truncated: j.results.length > 0 && after < j.results[0].index - 1,
            };
        }
        else if (a.action !== "status")
            throw new Error("INVALID_ACTION");
        return this.summary(j);
    }
    /** Aggregate scheduler pressure only. Never publish job or controller identifiers. */
    workload() {
        let bufferedOperations = 0, bufferedBytes = 0;
        for (const job of this.active.values()) {
            bufferedOperations += job.queue.length;
            bufferedBytes += job.bytes;
        }
        return { activeJobs: this.active.size, bufferedOperations, bufferedBytes };
    }
    tick() {
        const start = this.now();
        this.prune(start);
        if (!this.active.size)
            return;
        const jobs = [...this.active.values()];
        let count = 0;
        let operations = 0;
        // Round-robin visits preserve per-job order without starving other jobs or poll traffic.
        for (let n = 0; n < L.perTick * jobs.length &&
            operations < L.perTick &&
            this.now() - start < L.tickBudgetMs; n++) {
            const j = jobs[this.rotation++ % jobs.length];
            if (this.terminal(j)) {
                if (++count >= jobs.length)
                    break;
                continue;
            }
            if (!j.sealed &&
                !j.current &&
                !j.queue.length &&
                this.now() - j.emptySince > L.uploadIdleMs) {
                this.end(j, "cancelled", "UPLOAD_IDLE");
                continue;
            }
            try {
                this.runtime.heartbeat?.(j.context);
                if (!j.current && j.queue.length) {
                    j.state = "running";
                    j.current = this.runtime.start(j.queue[0].op, j.completed, j.context);
                }
                const result = j.current?.poll();
                if (result) {
                    operations++;
                    this.record(j, result);
                    if (!j.queue.length)
                        j.emptySince = this.now();
                    j.current = undefined;
                    if (!result.success && j.stop)
                        this.end(j, "failed", result.message ?? "OPERATION_FAILED");
                    count = 0;
                }
                else
                    count++;
                if (!this.terminal(j) && !j.queue.length && j.sealed)
                    this.end(j, j.failed ? "failed" : "completed");
                if (count >= jobs.length)
                    break;
            }
            catch (e) {
                this.end(j, "failed", String(e));
            }
        }
    }
}
