export const PACK_REVISION = 2;
export const PACK_LIMITS = {
    resultBytes: 8 * 1024 * 1024,
    results: 512,
    roster: 256,
    controlBytes: 512 * 1024,
};
/** Both endpoints must support the full revision before enabling it. */
export function supportsRevision(body) {
    return (body.protocolRevision === PACK_REVISION &&
        Object.keys(PACK_LIMITS).every((key) => body.limits?.[key] === PACK_LIMITS[key]));
}
export const PACK_CAPABILITIES = {
    simulatedPlayer: true,
    biomes: true,
    bulkBlockWrites: true,
    smallWriteBatches: true,
    guardedWrites: true,
    ownedEntityGroups: true,
    blockWriteModes: true,
    regionReadiness: true,
    regionReads: true,
    regionRanges: true,
    uniformRegions: true,
    sparseRegions: true,
    guardedViews: true,
    materialDefaults: true,
    compactReads: true,
    agentEvents: true,
    jobEvents: true,
    resultReceipts: true,
    readDispatch: true,
    initialReadDispatch: true,
};
/** Missing flags, malformed values and incomplete feature combinations
 * select legacy behavior on every registration. */
export function negotiateCapabilities(raw = {}, worldGeneration = false) {
    const c = {};
    for (const key of Object.keys(PACK_CAPABILITIES))
        c[key] = raw?.[key] === true;
    c.smallWriteBatches && (c.smallWriteBatches = c.bulkBlockWrites);
    c.guardedWrites && (c.guardedWrites = c.bulkBlockWrites);
    c.regionRanges && (c.regionRanges = c.regionReads);
    c.uniformRegions && (c.uniformRegions = c.regionReads);
    c.sparseRegions && (c.sparseRegions = c.uniformRegions);
    c.guardedViews && (c.guardedViews = c.compactReads && c.regionReadiness);
    c.jobEvents && (c.jobEvents = c.agentEvents);
    c.readDispatch && (c.readDispatch = (worldGeneration || c.simulatedPlayer) && c.resultReceipts);
    c.initialReadDispatch && (c.initialReadDispatch = c.readDispatch);
    return c;
}
