/** Wake hints only. Callers reconcile authoritative state after every wake. */
export interface AgentChange {
  agent: string;
  owner: string;
  kind: "damage" | "threat" | "navigation" | "action";
  actionId?: string;
}

/** Bounded generation-local cursors close the observe/subscribe race. */
export class AgentEvents {
  private sequence = 0;
  private versions = new Map<string, number>();
  private combatVersions = new Map<string, number>();
  private waiters = new Map<string, Set<() => void>>();
  private count = 0;
  private key(agent: string, owner: string, actionId?: string): string {
    return JSON.stringify([agent, owner, actionId ?? null]);
  }
  version(agent: string, owner: string, actionId?: string): number {
    return this.versions.get(this.key(agent, owner, actionId)) ?? 0;
  }
  /** Damage/threat cursor uses the same sequence as ordinary wake versions. */
  combatVersion(agent: string, owner: string): number {
    return this.combatVersions.get(this.key(agent, owner)) ?? 0;
  }
  publish(change: AgentChange): void {
    const keys = [this.key(change.agent, change.owner)];
    if (change.kind === "action" && change.actionId)
      keys.push(this.key(change.agent, change.owner, change.actionId));
    for (const key of keys)
      this.publishKey(
        key,
        change.kind === "damage" || change.kind === "threat"
      );
  }
  // Job keys have two components, distinct from all three-part agent keys.
  // A terminal ID is never reused within a world generation, so a hint that
  // raced ahead of the subscription remains useful until reset or eviction.
  completeJob(id: string, scope: string) {
    this.publishKey(JSON.stringify([id, scope]), false);
  }
  waitForJob(
    id: string,
    scope: string,
    timeoutMs: number,
    signal?: AbortSignal
  ) {
    return this.waitForKey(
      JSON.stringify([id, scope]),
      0,
      timeoutMs,
      signal,
      15000
    );
  }
  private publishKey(key: string, combat: boolean) {
    this.versions.delete(key);
    this.versions.set(key, ++this.sequence);
    if (combat) {
      this.combatVersions.delete(key);
      this.combatVersions.set(key, this.sequence);
      while (this.combatVersions.size > 4096)
        this.combatVersions.delete(this.combatVersions.keys().next().value!);
    }
    while (this.versions.size > 4096)
      this.versions.delete(this.versions.keys().next().value!);
    for (const done of this.waiters.get(key) ?? []) done();
  }
  reset(): void {
    this.versions.clear();
    this.combatVersions.clear();
    for (const group of this.waiters.values()) for (const done of group) done();
  }
  async wait(
    agent: string,
    owner: string,
    after: number,
    timeoutMs: number,
    signal?: AbortSignal,
    actionId?: string
  ): Promise<void> {
    return this.waitForKey(
      this.key(agent, owner, actionId),
      after,
      timeoutMs,
      signal
    );
  }
  private async waitForKey(
    key: string,
    after: number,
    timeoutMs: number,
    signal?: AbortSignal,
    maxWait = 1000
  ) {
    const changed = () =>
      signal?.aborted || (this.versions.get(key) ?? 0) !== after;
    if (changed()) return;
    // Excess callers retain reconciliation, without unbounded subscriptions.
    const subscribe = this.count < 1024;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        const group = this.waiters.get(key);
        if (group?.delete(done)) this.count--;
        if (group?.size === 0) this.waiters.delete(key);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, Math.min(maxWait, timeoutMs)));
      if (subscribe) {
        const group = this.waiters.get(key) ?? new Set<() => void>();
        group.add(done);
        this.waiters.set(key, group);
        this.count++;
      }
      signal?.addEventListener("abort", done, { once: true });
      if (changed()) done();
    });
  }
}
