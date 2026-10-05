import { BlockPermutation } from "@minecraft/server";

/** Resolve exact states: Bedrock may silently ignore keys for another block. */
export function resolveBlockPermutation(
  blockId: string,
  states?: Record<string, string | number | boolean>
): BlockPermutation {
  const permutation = BlockPermutation.resolve(blockId, states);
  const resolved = permutation.getAllStates();
  for (const [name, value] of Object.entries(states ?? {})) {
    if (
      !Object.prototype.hasOwnProperty.call(resolved, name) ||
      resolved[name] !== value
    )
      throw new Error(
        `Invalid state ${name}=${JSON.stringify(value)} for ${permutation.type.id}`
      );
  }
  return permutation;
}
