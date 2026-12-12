import { PACK_LIMITS } from "./task-protocol.js";
/** In-memory receipts for this pack generation. Retry delivery, never execution. */
export class ResultOutbox {
    constructor(now = Date.now, limits = {
        entries: PACK_LIMITS.results,
        bytes: PACK_LIMITS.resultBytes,
        ttlMs: 300000,
    }, compact) {
        this.now = now;
        this.limits = limits;
        this.compact = compact;
        this.entries = new Map();
        this.bytes = 0;
        this.compacted = 0;
        this.expired = 0;
    }
    remove(id) {
        const entry = this.entries.get(id);
        if (entry)
            this.bytes -= entry.bytes;
        this.entries.delete(id);
    }
    prune() {
        for (const [id, entry] of this.entries)
            if (entry.expiresAt <= this.now()) {
                this.remove(id);
                this.expired++;
            }
    }
    /** Pause the producer until the outstanding POST drains large payloads. */
    get underPressure() {
        return this.bytes >= this.limits.bytes / 2;
    }
    retain(result, remaining = 0) {
        this.prune();
        // Three bytes per UTF-16 code unit is a conservative UTF-8 bound and
        // does not require Node or TextEncoder in the Bedrock scripting runtime.
        // Retain the exact bytes measured here. Retrying delivery must not
        // re-serialize large ray arrays or observe later changes to task data.
        let json = JSON.stringify(result);
        let bytes = json.length * 3;
        // IDs are native task UUIDs. Reserve room even for a compact 1024-unit
        // message fully escaped by JSON, plus the envelope, for every later task.
        const previous = this.entries.get(result.id);
        const available = this.limits.bytes -
            this.bytes +
            (previous?.bytes ?? 0) -
            remaining * 24 * 1024;
        if (bytes > available && this.compact) {
            json = JSON.stringify(this.compact(result));
            bytes = json.length * 3;
            this.compacted++;
        }
        if (bytes > available ||
            (!previous && this.entries.size + remaining >= this.limits.entries))
            throw new Error("RESULT_OUTBOX_CAPACITY");
        this.remove(result.id);
        this.entries.set(result.id, {
            json,
            bytes,
            expiresAt: this.now() + this.limits.ttlMs,
        });
        this.bytes += bytes;
    }
    flush(generation, post) {
        if (this.sending)
            return this.sending;
        this.sending = this.drain(generation, post).finally(() => {
            this.sending = undefined;
        });
        return this.sending;
    }
    async drain(generation, post) {
        this.prune();
        while (this.entries.size) {
            const batch = [...this.entries].slice(0, 20);
            const rows = batch.map(([, entry]) => entry.json).join(",");
            await post(`{"generation":${JSON.stringify(generation)},"results":[${rows}]}`);
            for (const [id, entry] of batch)
                if (this.entries.get(id) === entry)
                    this.remove(id);
            this.prune();
        }
    }
}
