/** In-memory receipts for this pack generation. Retry delivery, never execution. */
export class ResultOutbox {
    constructor(now = Date.now, limits = {
        entries: 512,
        bytes: 8 * 1024 * 1024,
        ttlMs: 300000,
    }, compact) {
        this.now = now;
        this.limits = limits;
        this.compact = compact;
        this.entries = new Map();
        this.bytes = 0;
    }
    remove(id) {
        const entry = this.entries.get(id);
        if (entry)
            this.bytes -= entry.bytes;
        this.entries.delete(id);
    }
    prune() {
        for (const [id, entry] of this.entries)
            if (entry.expiresAt <= this.now())
                this.remove(id);
    }
    retain(result) {
        this.prune();
        // Three bytes per UTF-16 code unit is a conservative UTF-8 bound and
        // does not require Node or TextEncoder in the Bedrock scripting runtime.
        // Retain the exact bytes measured here. Retrying delivery must not
        // re-serialize large ray arrays or observe later changes to task data.
        let json = JSON.stringify(result);
        let bytes = json.length * 3;
        if (bytes > this.limits.bytes && this.compact) {
            result = this.compact(result);
            json = JSON.stringify(result);
            bytes = json.length * 3;
        }
        if (bytes > this.limits.bytes)
            throw new Error("RESULT_OUTBOX_BYTES_LIMIT");
        this.remove(result.id);
        while (this.entries.size >= this.limits.entries ||
            this.bytes + bytes > this.limits.bytes) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined)
                break;
            this.remove(oldest);
        }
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
