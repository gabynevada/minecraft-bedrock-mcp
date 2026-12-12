/** Normal requests and older packs retain the original operation limit. */
export const BLOCK_WRITE_BATCH_LIMIT = 64;
/** Negotiated groups of small writes cover at most 4,096 cells. */
export const SMALL_WRITE_BATCH_LIMIT = 256;
export const SMALL_WRITE_VOLUME = 16;
export function writeVolume({ from, to }) {
    return ((Math.abs(to.x - from.x) + 1) *
        (Math.abs(to.y - from.y) + 1) *
        (Math.abs(to.z - from.z) + 1));
}
/** Validate the entire group before executing the first mutation. */
export function validWriteBatch(operations, smallWrites = false) {
    if (!Array.isArray(operations) || operations.length === 0)
        return false;
    if (!smallWrites)
        return operations.length <= BLOCK_WRITE_BATCH_LIMIT;
    return (operations.length <= SMALL_WRITE_BATCH_LIMIT &&
        operations.every((op) => op?.from && op.to && writeVolume(op) <= SMALL_WRITE_VOLUME));
}
