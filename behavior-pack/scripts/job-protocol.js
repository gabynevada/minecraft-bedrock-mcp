export const JOB_LIMITS = {
    active: 8,
    perAgentPrincipal: 4,
    retained: 64,
    recentIds: 4096,
    createWindowMs: 30000,
    clockSkewMs: 5000,
    operations: 100000,
    append: 1024,
    commandCharacters: 8192,
    buffered: 4096,
    bytes: 1048576,
    results: 128,
    receipts: 128,
    retentionMs: 600000,
    uploadIdleMs: 120000,
    perTick: 64,
    tickBudgetMs: 3,
};
/** Conservative UTF-8 bound shared by uploaders and the native queue. */
export function operationBytes(op) {
    return JSON.stringify(op).length * 3;
}
export const UPLOAD_PAGE_BYTES = 200000;
export const SUBMIT_LIMIT = 512;
