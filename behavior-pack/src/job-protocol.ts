// Generated from src/jobs/protocol.ts by scripts/sync-pack-sources.mjs. Do not edit.
import type { AgentInput, AgentTask, Point } from "./agent-protocol.js";
export const JOB_LIMITS = {
  active: 8,
  perAgentPrincipal: 4,
  retained: 64,
  recentIds: 4096,
  createWindowMs: 30_000,
  clockSkewMs: 5000,
  operations: 100_000,
  append: 1024,
  commandCharacters: 8192,
  buffered: 4096,
  bytes: 1_048_576,
  results: 128,
  receipts: 128,
  retentionMs: 600_000,
  uploadIdleMs: 120_000,
  perTick: 64,
  tickBudgetMs: 3,
} as const;
export interface BuildCell {
  position: Point;
  block: string;
  /** Face of the support, not the target. Defaults to Up. */
  face?: AgentInput["face"];
}
export interface BuildPattern {
  origin: Point;
  palette: Record<string, string>;
  rows: string[];
}
export interface BuildMetrics {
  placed: number;
  matched: number;
  attempts: number;
  retries: number;
  moves: number;
  distance: number;
  swaps: number;
  ticks: number;
}
export type JobOperation =
  | ({ type: "build" } & BuildCell)
  | { type: "command"; command: string }
  | {
      type: "set";
      position: Point;
      block: string;
      states?: Record<string, string | number | boolean>;
    }
  | {
      type: "fill";
      from: Point;
      to: Point;
      block: string;
      states?: Record<string, string | number | boolean>;
    }
  | { type: "agent"; input: AgentInput };
/** Conservative UTF-8 bound shared by uploaders and the native queue. */
export function operationBytes(op: JobOperation): number {
  return JSON.stringify(op).length * 3;
}

export const UPLOAD_PAGE_BYTES = 200_000;

export interface JobInput {
  action:
    | "capabilities"
    | "blueprint"
    | "create"
    | "append"
    | "seal"
    | "status"
    | "results"
    | "cancel";
  job_id?: string;
  generation?: string;
  kind?: "commands" | "agent";
  agent?: string;
  agent_id?: string;
  on_error?: "stop" | "continue";
  sequence?: number;
  operations?: JobOperation[];
  blocks?: BuildCell[] | BuildPattern;
  after?: number;
  wait_ms?: number;
}
/** Internal single-page submission. Never part of the public jobs schema. */
export type PackJobInput =
  | JobInput
  | (Omit<JobInput, "action"> & {
      action: "submit";
      kind: "commands";
      operations: JobOperation[];
    });
export const SUBMIT_LIMIT = 512;
export interface JobTask {
  type: "jobOp";
  id: string;
  scope: string;
  input: PackJobInput;
  hash?: string;
  actor?: AgentTask;
}
export interface OperationResult {
  build?: BuildMetrics;
  success: boolean;
  message?: string;
  data?: unknown;
}
/** Only the first successful create can confirm an ownership transfer. */
export type JobCreation = JobSummary & { transferred_agent_id?: string };
export interface JobSummary {
  build?: BuildMetrics;
  completion_events?: boolean;
  job_id: string;
  generation: string;
  kind: "commands" | "agent";
  state: "open" | "running" | "completed" | "failed" | "cancelled";
  sealed: boolean;
  accepted: number;
  completed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  next_sequence: number;
  buffered: number;
  available: number;
  available_bytes: number;
  elapsed_ms: number;
  reason?: string;
  failures: JobReceipt[];
}
export interface JobReceipt extends OperationResult {
  index: number;
}
