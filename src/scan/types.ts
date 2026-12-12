import type { Vector3 } from "../types/minecraft.js";
import type { HeightmapColumn } from "../utils/render/heightmap-ascii.js";

/** Integer, inclusive world bounds. Scan v2 initially supports the Overworld. */
export interface Bounds3 {
  min: Vector3;
  max: Vector3;
}
export interface Bounds2 {
  min: { x: number; z: number };
  max: { x: number; z: number };
}
export interface Coverage {
  requested: number;
  observed: number;
  unknown: number;
  complete: boolean;
}
export interface CaptureInterval {
  startedAt: number;
  completedAt: number;
}
export interface BlockSample extends Vector3 {
  block: string | null;
  states: Record<string, string | number | boolean>;
  loaded: boolean;
}
export interface VolumeObservation {
  kind: "volume";
  dimension: "minecraft:overworld";
  bounds: Bounds3;
  resolution: 1;
  coverage: Coverage;
  capture: CaptureInterval;
  readCalls: number;
  points: BlockSample[];
}
/** Internal x/z/y grid. Zero means unknown, other indices are one-based.
 * At most 32,768 distinct cells can contribute entries. */
export interface PackedVolume extends Omit<VolumeObservation, "points"> {
  indices: Uint16Array;
  palette: Array<{ block: string; states: BlockSample["states"] }>;
}
export interface SurfaceObservation {
  kind: "surface";
  dimension: "minecraft:overworld";
  bounds: Bounds2;
  resolution: 1;
  coverage: Coverage;
  capture: CaptureInterval;
  readCalls: number;
  columns: HeightmapColumn[];
}
export type Observation = VolumeObservation | SurfaceObservation;

export interface StructureCandidate {
  id: string;
  kind: "construction" | "vegetation" | "terrain";
  bounds: Bounds3;
  columns: number;
  materials: string[];
  clipped: boolean;
  /** Always inferred; a candidate is not a verified building identity. */
  heuristic: true;
}
export interface Footprint {
  width: number;
  depth: number;
  height: number;
}
export interface SiteProposal {
  bounds: Bounds3;
  status: "unvalidated";
  groundY: number;
  reason: string;
}
export interface SurveyAnalysis {
  candidates: StructureCandidate[];
  sites: SiteProposal[];
  warnings: string[];
}
export interface SiteRequirements {
  /** Proposed construction envelope, including floor blocks. Must be air. */
  bounds: Bounds3;
  /** Air margin around x/z and above the envelope. Default zero. */
  clearance?: number;
  /** Other regions that must remain untouched; setback is horizontal. */
  exclude?: Bounds3[];
  setback?: number;
}
export interface SiteIssue extends Vector3 {
  reason: string;
  block?: string | null;
}
export interface SiteValidation {
  status: "clear" | "blocked" | "unknown";
  coverage: Coverage;
  bounds: Bounds3;
  checkedBounds: Bounds3;
  issues: SiteIssue[];
  issueCount: number;
  checks: { clearance: boolean; support: boolean; exclusions: boolean };
}
