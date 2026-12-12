import { SharedWork } from "../shared-work.js";
import { Worker } from "node:worker_threads";
import type { ToolImage } from "../../types.js";
import {
  renderVoxelViews,
  toToolImages,
  type VoxelViewInput,
} from "./views.js";

interface Job {
  input: VoxelViewInput;
  resolve: (images: ToolImage[]) => void;
  reject: (reason: unknown) => void;
  cleanup: () => void;
}
interface Slot {
  worker: Worker;
  job?: Job;
  idle?: ReturnType<typeof setTimeout>;
}

/** One packed snapshot per job. No transfer list: historical frames still
 * own their grid after rendering. Workers are started only for expensive views. */
export class VoxelPool {
  private readonly slots = new Set<Slot>();
  private readonly queue: Job[] = [];
  private closed = false;
  private unsupported = false;

  private readonly frames = new SharedWork<ToolImage[]>();

  /** Only use after snapshot ownership and expiry checks. The snapshot
   * fixes the grid and scene. View order and cut height affect the pixels. */
  async renderSnapshot(
    snapshot: object,
    input: VoxelViewInput,
    signal?: AbortSignal
  ): Promise<ToolImage[]> {
    const key = JSON.stringify([
      input.views,
      input.cutY,
      input.scale,
      input.crop,
      input.player,
      input.origin,
      input.size,
    ]);
    const images = await this.frames.join(snapshot, key, signal, (active) =>
      this.render(input, active)
    );
    return images.map((image) => ({ ...image }));
  }

  async render(
    input: VoxelViewInput,
    signal?: AbortSignal
  ): Promise<ToolImage[]> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("Renderer closed");
    const iso = input.views.filter((v) => v.startsWith("iso")).length;
    if (
      this.unsupported ||
      !("packed" in input) ||
      input.packed.indices.length * iso < 8192
    )
      return toToolImages(renderVoxelViews(input));
    if (this.queue.length >= 8)
      throw new Error(
        "Render queue full. Retry the scan after another render finishes."
      );
    return new Promise((resolve, reject) => {
      const abort = () => {
        const index = this.queue.indexOf(job);
        if (index >= 0) this.queue.splice(index, 1);
        // Let a running worker finish its bounded frame. It cannot take a
        // second job until its reply arrives, even if the caller is gone.
        reject(signal?.reason);
      };
      const job: Job = {
        input,
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener("abort", abort),
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.queue.push(job);
      this.drain();
    });
  }

  private drain() {
    while (this.queue.length) {
      let slot = [...this.slots].find((s) => !s.job);
      if (!slot && this.slots.size >= 2) return;
      const job = this.queue.shift()!;
      if (!slot && !this.unsupported) {
        try {
          slot = this.open();
        } catch {
          this.unsupported = true;
        }
      }
      if (!slot) {
        job.cleanup();
        try {
          job.resolve(toToolImages(renderVoxelViews(job.input)));
        } catch (error) {
          job.reject(error);
        }
        continue;
      }
      clearTimeout(slot.idle);
      slot.job = job;
      slot.worker.ref();
      try {
        slot.worker.postMessage(job.input);
      } catch (error) {
        this.finish(slot, { error: String(error) });
      }
    }
  }

  private open(): Slot {
    const path = import.meta.url.endsWith(".ts")
      ? "./voxel-worker.ts"
      : "./voxel-worker.js";
    const worker = new Worker(new URL(path, import.meta.url));
    const slot = { worker };
    this.slots.add(slot);
    worker.on("message", (response: { images?: ToolImage[]; error?: string }) =>
      this.finish(slot, response)
    );
    worker.on("error", (error) => this.remove(slot, error));
    worker.on("exit", () =>
      this.remove(slot, new Error("Render worker exited"))
    );
    return slot;
  }

  private finish(
    slot: Slot,
    response: { images?: ToolImage[]; error?: string }
  ) {
    if (!slot.job) return;
    const { resolve, reject, cleanup } = slot.job;
    delete slot.job;
    cleanup();
    if (response.images) resolve(response.images);
    else reject(new Error(response.error ?? "Missing render result"));
    slot.worker.unref();
    slot.idle = setTimeout(() => this.remove(slot), 30000);
    slot.idle.unref();
    this.drain();
  }

  private remove(slot: Slot, error?: unknown) {
    if (!this.slots.delete(slot)) return;
    clearTimeout(slot.idle);
    slot.job?.cleanup();
    slot.job?.reject(error);
    delete slot.job;
    void slot.worker.terminate();
    this.drain();
  }

  dispose() {
    this.closed = true;
    const error = new Error("Renderer closed");
    for (const job of this.queue.splice(0)) {
      job.cleanup();
      job.reject(error);
    }
    for (const slot of this.slots) this.remove(slot, error);
  }
}
