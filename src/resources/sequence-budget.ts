const MIB = 1024 * 1024;
export const RECEIPT_BYTES = MIB;
export type ReserveSequenceBytes = (bytes: number) => boolean;

/** Accounts for retained serialized results from admission through MCP formatting.
 * The completed resource store and temporary child allocations are separate. */
export class SequenceBudget {
  private total = 0;
  private readonly owners = new Map<string, number>();

  constructor(
    private readonly globalLimit = 128 * MIB,
    private readonly ownerLimit = 64 * MIB
  ) {}

  async run<T>(
    owner: string,
    action: (reserve: ReserveSequenceBytes) => Promise<T>
  ): Promise<T> {
    let held = 0;
    let closed = false;
    try {
      return await action((bytes) => {
        const owned = this.owners.get(owner) ?? 0;
        if (
          closed ||
          !Number.isSafeInteger(bytes) ||
          bytes <= 0 ||
          owned + bytes > this.ownerLimit ||
          this.total + bytes > this.globalLimit
        )
          return false;
        held += bytes;
        this.total += bytes;
        this.owners.set(owner, owned + bytes);
        return true;
      });
    } finally {
      closed = true;
      if (held) {
        this.total -= held;
        const remaining = this.owners.get(owner)! - held;
        if (remaining) this.owners.set(owner, remaining);
        else this.owners.delete(owner);
      }
    }
  }
}
