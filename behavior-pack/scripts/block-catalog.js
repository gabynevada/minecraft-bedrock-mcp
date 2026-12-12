import { BlockPermutation, BlockStates, BlockTypes } from "@minecraft/server";
/** Metadata comes from this running world's registry, never an external wiki. */
export function blockDefaults(block) {
    if (!/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(block) || block.length > 128)
        throw new Error("Invalid block ID");
    const id = block.includes(":") ? block : `minecraft:${block}`;
    if (!BlockTypes.get(id))
        throw new Error(`Unknown block ID: ${id}`);
    return { block: id, states: BlockPermutation.resolve(id).getAllStates() };
}
export function describeBlock(block) {
    const { block: id, states: defaults } = blockDefaults(block);
    return {
        block: id,
        source: "runtime_registry",
        states: Object.fromEntries(Object.entries(defaults).map(([name, value]) => [
            name,
            {
                default: value,
                values: BlockStates.get(name)?.validValues ?? [value],
            },
        ])),
        example: {
            action: "set_block",
            x: 0,
            y: 64,
            z: 0,
            block_id: id,
            states: defaults,
        },
        note: "Values describe each state's registry domain. Custom block combinations may impose additional constraints; placement still validates the full permutation.",
    };
}
export function searchBlocks(prefix = "", offset = 0) {
    if (!/^[a-z0-9_:./-]{0,128}$/.test(prefix) ||
        !Number.isSafeInteger(offset) ||
        offset < 0)
        throw new Error("Invalid block catalog prefix or offset");
    const matches = BlockTypes.getAll()
        .map((b) => b.id)
        .filter((id) => id.includes(prefix))
        .sort();
    const blocks = matches.slice(offset, offset + 64);
    return {
        source: "runtime_registry",
        blocks,
        total: matches.length,
        offset,
        nextOffset: offset + blocks.length < matches.length ? offset + blocks.length : null,
    };
}
