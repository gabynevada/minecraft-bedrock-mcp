import { randomUUID } from "node:crypto";
import type { Observation, SurveyAnalysis } from "./types.js";
import type { SceneEntity, ScenePlayer } from "../utils/render/views.js";

export interface ScanSnapshot {
  id: string;
  observation: Observation;
  analysis?: SurveyAnalysis;
  expiresAt: number;
  owner: string;
  scene?: { player?: ScenePlayer; entities: SceneEntity[]; truncated: boolean };
}

/** Historical observations only. Never used by validate_site. */
export class ScanSnapshots {
  private entries = new Map<string, ScanSnapshot>();
  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 16,
    private readonly maxCells = 131072,
    private readonly ttl = 30000
  ) {}

  clear(): void {
    this.entries.clear();
  }

  private prune(): void {
    for (const [id, entry] of this.entries)
      if (entry.expiresAt <= this.now()) this.entries.delete(id);
  }

  put(
    owner: string,
    observation: Observation,
    analysis?: SurveyAnalysis
  ): ScanSnapshot {
    this.prune();
    const cells = observation.coverage.requested;
    if (cells > this.maxCells)
      throw new Error("Observation exceeds snapshot capacity.");
    let retained = [...this.entries.values()].reduce(
      (n, s) => n + s.observation.coverage.requested,
      0
    );
    while (
      this.entries.size >= this.maxEntries ||
      retained + cells > this.maxCells
    ) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      retained -= oldest[1].observation.coverage.requested;
      this.entries.delete(oldest[0]);
    }
    const snapshot: ScanSnapshot = {
      id: randomUUID(),
      owner,
      observation,
      expiresAt: this.now() + this.ttl,
      ...(analysis ? { analysis } : {}),
    };
    this.entries.set(snapshot.id, snapshot);
    return snapshot;
  }

  get(owner: string, id: string): ScanSnapshot {
    this.prune();
    const entry = this.entries.get(id);
    if (!entry || entry.owner !== owner)
      throw new Error(
        "Snapshot unavailable or expired. Run survey or inspect with explicit bounds again."
      );
    return entry;
  }
}
