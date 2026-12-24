import { VoxelPool } from "../../utils/render/voxel-pool.js";
import { AIR_BLOCKS } from "../../utils/render/voxel-grid.js";
import { BaseTool } from "../base/tool.js";
import type { InputSchema, ToolCallResult } from "../../types.js";
import type { World } from "../../types/minecraft.js";
import { agentContext } from "../../agent/context.js";
import { scanSchema, type ScanArgs } from "../../scan/schema.js";
import { ScanSnapshots, type ScanSnapshot } from "../../scan/snapshots.js";
import {
  readSurface,
  readPackedVolume,
  validateBounds2,
  validateBounds3,
} from "../../scan/reader.js";
import {
  analyzeSurvey,
  siteReadBounds,
  validateSite,
} from "../../scan/analysis.js";
import type {
  Bounds2,
  Bounds3,
  Observation,
  SurfaceObservation,
  SurveyAnalysis,
  PackedVolume,
} from "../../scan/types.js";
import { renderHeightmap } from "../../utils/render/heightmap-ascii.js";
import { renderVolume } from "../../utils/render/volume-ascii.js";
import {
  renderTerrainViews,
  toToolImages,
  viewCaption,
  TERRAIN_VIEWS,
  type TerrainView,
  type ScenePlayer,
  type SceneEntity,
} from "../../utils/render/views.js";

type InspectArgs = Extract<ScanArgs, { action: "inspect" }>;
type SurveyArgs = Extract<ScanArgs, { action: "survey" }>;

/** Infer depth only from the footprint and its one-column inspection margin.
 * Keep the minimum depth below the candidate even on an incomplete survey. */
function candidateBounds(surface: SurfaceObservation, { min, max }: Bounds3) {
  const from = { x: min.x - 1, y: min.y - 16, z: min.z - 1 };
  const to = { x: max.x + 1, y: Math.min(319, max.y + 1), z: max.z + 1 };
  for (const { x, z, y, groundY } of surface.columns) {
    if (y === null || x < from.x || x > to.x || z < from.z || z > to.z)
      continue;
    from.y = Math.min(from.y, (groundY ?? y) - 1);
  }
  from.y = Math.max(-64, from.y);
  return validateBounds3({ min: from, max: to });
}

/** Logical exclusion/reference bounds are not constrained by the read budget. */
function logicalBounds(b: Bounds3): Bounds3 {
  return {
    min: {
      x: Math.min(b.min.x, b.max.x),
      y: Math.min(b.min.y, b.max.y),
      z: Math.min(b.min.z, b.max.z),
    },
    max: {
      x: Math.max(b.min.x, b.max.x),
      y: Math.max(b.min.y, b.max.y),
      z: Math.max(b.min.z, b.max.z),
    },
  };
}
function owner(): string {
  const c = agentContext.getStore();
  return c
    ? JSON.stringify([c.access?.principal ?? "local", c.controllerKey])
    : "local";
}
function evidence(
  o: Observation,
  historical: boolean,
  coverageLabel = "Coverage"
): string {
  const c = o.coverage;
  return `${historical ? "Historical snapshot (world may have changed)" : "Fresh observation"}. ${o.dimension}; inclusive bounds ${JSON.stringify(o.bounds)}.\n${coverageLabel}: ${c.observed}/${c.requested} observed, ${c.unknown} unknown; ${c.complete ? "complete" : "incomplete"}; resolution 1. Captured ${new Date(o.capture.startedAt).toISOString()} to ${new Date(o.capture.completedAt).toISOString()}.`;
}
function metadata(snapshot: ScanSnapshot, historical: boolean) {
  const o = snapshot.observation;
  return {
    snapshot_id: snapshot.id,
    expires_at: snapshot.expiresAt,
    historical,
    dimension: o.dimension,
    bounds: o.bounds,
    resolution: o.resolution,
    coverage: o.coverage,
    capture: o.capture,
    readCalls: historical ? 0 : o.readCalls,
  };
}
function surveyText(a: SurveyAnalysis): string {
  return `\nCandidates (heuristic surface groups, not verified buildings): ${JSON.stringify(a.candidates)}\nSites (unvalidated; call validate_site before building): ${JSON.stringify(a.sites)}${a.warnings.length ? `\nWarnings: ${a.warnings.join(" ")}` : ""}`;
}
function entitySummary(entities: SceneEntity[]): string {
  const counts = new Map<string, number>();
  for (const entity of entities)
    counts.set(entity.typeId, (counts.get(entity.typeId) ?? 0) + 1);
  const kinds = [...counts].sort((a, b) => b[1] - a[1]);
  return (
    kinds
      .slice(0, 12)
      .map(([kind, count]) => `${count} ${kind}`)
      .join(", ") +
      (kinds.length > 12 ? `, ${kinds.length - 12} other types` : "") || "none"
  );
}

/** Checked before a volume is read, because its snapshot can push out an older one. */
function checkCut({ min, max }: Bounds3, cut: number | undefined): void {
  if (cut !== undefined && (cut < min.y || cut > max.y))
    throw new Error("cut_y must be within the observed volume.");
}

/** Decision-oriented observations; exact readback/export belongs to other tools. */
export class ScanTool extends BaseTool {
  readonly name = "scan";
  readonly description =
    "Survey terrain for candidate objects and unvalidated sites; inspect explicit volumes or re-render historical snapshots; validate_site freshly checks the full construction envelope, support and exclusions. Explicit bounds or target required. Candidates are heuristic, not building identities. Use survey → validate_site → build; inspect only to resolve remaining uncertainty. Overworld only; inclusive integer bounds. Exact readback: block_query.read. Export: schematic.capture.";
  override readonly nativeInputSchema = scanSchema;
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Task",
        enum: ["survey", "inspect", "validate_site"],
      },
    },
    required: ["action"],
  };
  private readonly renderer = new VoxelPool();
  override dispose() {
    this.renderer.dispose();
  }
  private snapshots = new ScanSnapshots();
  private generation = 0;
  override setWorld(world: World | null): void {
    super.setWorld(world);
    this.generation++;
    this.snapshots.clear();
  }
  private current(world: World, generation: number): void {
    agentContext.getStore()?.signal?.throwIfAborted();
    if (this.world !== world || this.generation !== generation)
      throw new Error(
        "World connection changed during observation. Retry with explicit bounds."
      );
  }
  async execute(input: unknown): Promise<ToolCallResult> {
    const parsed = scanSchema.safeParse(input);
    if (!parsed.success)
      return this.createErrorResponse(
        `Invalid scan arguments: ${parsed.error.message}`
      );
    return this.executeParsed(parsed.data as ScanArgs);
  }

  protected override async executeParsed(
    args: ScanArgs
  ): Promise<ToolCallResult> {
    const world = this.world;
    if (!world)
      return this.createErrorResponse(
        "Minecraft behavior pack is not connected."
      );
    const generation = this.generation;
    try {
      if (args.action === "survey") {
        const reference = args.reference
          ? logicalBounds(args.reference)
          : undefined;
        if (
          (args.side !== undefined || args.setback !== undefined) &&
          !reference
        )
          throw new Error("side/setback require reference bounds.");
        const { bounds, player } = await this.surveyBounds(world, args);
        this.current(world, generation);
        const observation = await readSurface(world, bounds);
        this.current(world, generation);
        const analysis = analyzeSurvey(observation, args.footprint, {
          ...(reference ? { reference } : {}),
          ...(args.side ? { side: args.side } : {}),
          ...(args.setback !== undefined ? { setback: args.setback } : {}),
        });
        const snapshot = this.snapshots.put(owner(), observation, analysis);
        snapshot.scene = await this.scene(world, observation, player);
        this.current(world, generation);
        return this.surfaceResult(snapshot, false, args.render);
      }
      if (args.action === "validate_site") {
        const requirements = {
          bounds: validateBounds3(args.bounds),
          ...(args.clearance !== undefined
            ? { clearance: args.clearance }
            : {}),
          ...(args.exclude ? { exclude: args.exclude.map(logicalBounds) } : {}),
          ...(args.setback !== undefined ? { setback: args.setback } : {}),
        };
        const observation = await readPackedVolume(
          world,
          siteReadBounds(requirements)
        );
        this.current(world, generation);
        const validation = validateSite(observation, requirements);
        return {
          success: true,
          message: `${evidence(observation, false, "Enclosing read-box coverage")}\nRequired-cell coverage: ${validation.coverage.observed}/${validation.coverage.requested} observed, ${validation.coverage.unknown} unknown. This covers construction/clearance air and support directly below the footprint; cells below the surrounding clearance margin are not required.\nSite status: ${validation.status}.\n${JSON.stringify(validation)}\nRevalidate after changes and immediately before building.`,
          data: {
            action: args.action,
            dimension: observation.dimension,
            resolution: 1,
            capture: observation.capture,
            readCalls: observation.readCalls,
            readCoverage: observation.coverage,
            ...validation,
          },
        };
      }
      let snapshot: ScanSnapshot;
      let historical = false;
      const warnings: string[] = [];
      if ("bounds" in args) {
        const bounds = validateBounds3(args.bounds);
        checkCut(bounds, args.render?.cut_y);
        const observation = await readPackedVolume(world, bounds);
        this.current(world, generation);
        snapshot = this.snapshots.put(owner(), observation);
        snapshot.scene = await this.scene(world, observation);
        this.current(world, generation);
      } else {
        snapshot = this.snapshots.get(owner(), args.snapshot_id);
        if (args.candidate_id !== undefined) {
          if (snapshot.observation.kind !== "surface")
            throw new Error("candidate_id requires a survey snapshot.");
          const candidate = snapshot.analysis?.candidates.find(
            (c) => c.id === args.candidate_id
          );
          if (!candidate)
            throw new Error("Unknown candidate_id for this survey snapshot.");
          const bounds = candidateBounds(
            snapshot.observation,
            candidate.bounds
          );
          warnings.push(
            "Candidate membership and depth are inferred from the historical survey within the footprint and its one-column margin. This volume may include other objects or clip buried or tall structures. Use explicit bounds for more depth."
          );
          if (candidate.clipped)
            warnings.push(
              "The candidate touched the survey boundary; its full horizontal extent is unknown."
            );
          checkCut(bounds, args.render?.cut_y);
          const observation = await readPackedVolume(world, bounds);
          this.current(world, generation);
          snapshot = this.snapshots.put(owner(), observation);
          snapshot.scene = await this.scene(world, observation);
          this.current(world, generation);
        } else historical = true;
      }
      if (snapshot.observation.kind === "surface") {
        if (args.render?.format === "plans" || args.render?.cut_y !== undefined)
          throw new Error(
            "Surface snapshots support terrain images/text only. Pass candidate_id or explicit volume bounds for plans/cutaways."
          );
        const views = args.render?.views;
        if (
          views?.some((v) => !(TERRAIN_VIEWS as readonly string[]).includes(v))
        )
          throw new Error("Surface snapshots support only top and iso views.");
        return this.surfaceResult(snapshot, true, {
          ...(views ? { views: views as TerrainView[] } : {}),
          ...(args.render?.format ? { format: args.render.format } : {}),
        });
      }
      const result = await this.volumeResult(
        snapshot,
        historical,
        args,
        warnings
      );
      this.current(world, generation);
      return result;
    } catch (error) {
      return this.createErrorResponse(
        error instanceof Error ? error.message : String(error)
      );
    }
  }
  private async surveyBounds(
    world: World,
    args: SurveyArgs
  ): Promise<{ bounds: Bounds2; player?: ScenePlayer }> {
    if ("bounds" in args) return { bounds: validateBounds2(args.bounds) };
    let target: { x: number; z: number };
    let marker: ScenePlayer | undefined;
    if ("player_name" in args.target) {
      const name = args.target.player_name;
      const player = (await world.getPlayers()).find((p) => p.name === name);
      if (!player) throw new Error(`Player '${name}' is not online.`);
      const query = await player.query();
      if (query.dimension !== "minecraft:overworld")
        throw new Error(
          "Player dimension must be confirmed as minecraft:overworld. Supply Overworld coordinates or use a current behavior pack."
        );
      if (
        !query.location ||
        ![query.location.x, query.location.y, query.location.z].every(
          Number.isFinite
        )
      )
        throw new Error(
          "Player query did not return a valid same-tick location."
        );
      marker = {
        ...query.location,
        ...(Number.isFinite(query.yRot) ? { yaw: query.yRot } : {}),
      };
      target = {
        x: Math.floor(query.location.x),
        z: Math.floor(query.location.z),
      };
    } else target = args.target;
    const radius = args.radius ?? 16;
    return {
      bounds: validateBounds2({
        min: { x: target.x - radius, z: target.z - radius },
        max: { x: target.x + radius, z: target.z + radius },
      }),
      ...(marker ? { player: marker } : {}),
    };
  }
  private surfaceResult(
    snapshot: ScanSnapshot,
    historical: boolean,
    render?: SurveyArgs["render"]
  ): ToolCallResult {
    const observation = snapshot.observation as SurfaceObservation;
    const player = snapshot.scene?.player;
    const entities = snapshot.scene?.entities ?? [];
    const analysis = snapshot.analysis ?? {
      candidates: [],
      sites: [],
      warnings: [],
    };
    const bounds = {
      x: observation.bounds.min.x,
      z: observation.bounds.min.z,
      x2: observation.bounds.max.x,
      z2: observation.bounds.max.z,
    };
    const counts: Record<string, number> = {};
    let waterDepth = 0;
    for (const c of observation.columns) {
      if (c.blockName !== null)
        counts[c.blockName] = (counts[c.blockName] ?? 0) + 1;
      if (
        c.blockName?.includes("water") &&
        c.groundY !== undefined &&
        c.y !== null
      )
        waterDepth = Math.max(waterDepth, c.y - c.groundY);
    }
    const surface = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([block, count]) => ({ block, count }));
    let message = `${evidence(observation, historical)}\nSnapshot: ${snapshot.id}. Surface: ${JSON.stringify(surface)}${waterDepth ? ` (water up to ${waterDepth} deep)` : ""}.${surveyText(analysis)}`;
    message += `\nEntities captured after blocks: ${entitySummary(entities)}${snapshot.scene?.truncated ? " (truncated)" : ""}`;
    const data = {
      action: historical ? "inspect" : "survey",
      ...metadata(snapshot, historical),
      surface,
      ...analysis,
      entities,
    };
    if (render?.format === "text") {
      const text = renderHeightmap({
        bounds,
        columns: observation.columns,
        ...(player ? { player } : {}),
      });
      return {
        success: true,
        message: `${message}\n${text.relief}\n${text.material}\n${text.legend}`,
        data,
      };
    }
    const views = [...new Set(render?.views ?? ["top" as const])];
    const regions = [
      ...analysis.candidates.map((c) => ({
        label: c.id,
        x0: c.bounds.min.x,
        z0: c.bounds.min.z,
        x1: c.bounds.max.x,
        z1: c.bounds.max.z,
        color: [230, 70, 190] as [number, number, number],
      })),
      ...analysis.sites.map((s, i) => ({
        label: `SITE${i + 1}`,
        x0: s.bounds.min.x,
        z0: s.bounds.min.z,
        x1: s.bounds.max.x,
        z1: s.bounds.max.z,
        color: [255, 225, 40] as [number, number, number],
      })),
    ];
    const images = renderTerrainViews({
      bounds,
      columns: observation.columns,
      views,
      regions,
      entities,
      ...(player ? { player } : {}),
    });
    message += `\nTop-map boxes: magenta=candidate (heuristic); yellow=SITE (unvalidated).\n${views.map((v) => viewCaption(v, "terrain", false)).join("\n")}`;
    return { success: true, message, data, images: toToolImages(images) };
  }
  private async volumeResult(
    snapshot: ScanSnapshot,
    historical: boolean,
    args: InspectArgs,
    warnings: string[]
  ): Promise<ToolCallResult> {
    const observation = snapshot.observation as PackedVolume;
    const entities = snapshot.scene?.entities ?? [];
    const { min, max } = observation.bounds;
    const size: [number, number, number] = [
      max.x - min.x + 1,
      max.y - min.y + 1,
      max.z - min.z + 1,
    ];
    let nonAir = 0;
    const counts = new Map<string, number>();
    const names = observation.palette.map(({ block }) =>
      AIR_BLOCKS.has(block) ? null : block
    );
    // Preserve first occurrence as the tie-breaker, regardless of slice arrival order.
    for (const index of observation.indices) {
      const block = names[index - 1];
      if (block) {
        nonAir++;
        counts.set(block, (counts.get(block) ?? 0) + 1);
      }
    }
    const materials = [...counts]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([block, count]) => ({ block, count }));
    let message = `${evidence(observation, historical)}\nSnapshot: ${snapshot.id}. ${nonAir} non-air blocks. Materials: ${JSON.stringify(materials)}.\nObserved volume only; this is not a building identity or a site clearance check.${warnings.length ? `\nWarnings: ${warnings.join(" ")}` : ""}`;
    message += `\nEntities captured after blocks: ${entitySummary(entities)}${snapshot.scene?.truncated ? " (truncated)" : ""}`;
    const data = {
      action: "inspect",
      ...metadata(snapshot, historical),
      nonAir,
      materials,
      warnings,
      entities,
    };
    const cut = args.render?.cut_y;
    checkCut({ min, max }, cut);
    if (args.render?.format === "text" || args.render?.format === "plans") {
      const output = renderVolume({
        origin: min,
        size: [size[0], cut === undefined ? size[1] : cut - min.y + 1, size[2]],
        packed: observation,
        includeAnalysis: false,
        includeSection: true,
        includePlans: args.render.format === "plans",
      });
      return {
        success: true,
        message: `${message}\n${output.section}${args.render.format === "plans" ? `\n${output.plans}` : ""}\nASCII legend: !=unknown/unread; #=solid; G=glass; D=door; ==panel; *=light; :=ground; ?=other; blank/·=observed air (no verified room identity).`,
        data,
      };
    }
    const views = [...new Set(args.render?.views ?? ["iso" as const])];
    const images = await this.renderer.renderSnapshot(
      snapshot,
      {
        origin: min,
        size,
        packed: observation,
        views,
        entities,
        ...(cut !== undefined ? { cutY: cut } : {}),
      },
      agentContext.getStore()?.signal
    );
    message += `\n${views.map((v) => viewCaption(v, "voxel", cut !== undefined)).join("\n")}`;
    return { success: true, message, data, images };
  }

  private async scene(
    world: World,
    observation: Observation,
    player?: ScenePlayer
  ): Promise<NonNullable<ScanSnapshot["scene"]>> {
    const empty = {
      entities: [] as SceneEntity[],
      truncated: false,
      ...(player ? { player } : {}),
    };
    if (typeof world.entityOp !== "function") return empty;
    const bounds = observation.bounds;
    const heights =
      observation.kind === "surface"
        ? observation.columns.flatMap((c) => (c.y === null ? [] : [c.y]))
        : [];
    const y0 =
      observation.kind === "volume"
        ? observation.bounds.min.y
        : heights.length
          ? Math.min(...heights)
          : 64;
    const y1 =
      observation.kind === "volume"
        ? observation.bounds.max.y
        : heights.length
          ? Math.max(...heights) + 8
          : 72;
    const center = {
      x: (bounds.min.x + bounds.max.x + 1) / 2,
      y: (y0 + y1 + 1) / 2,
      z: (bounds.min.z + bounds.max.z + 1) / 2,
    };
    try {
      const response = await world.entityOp({
        op: "query",
        // New packs filter the box before truncating. Keep a covering
        // sphere and the final location check for older packs.
        sceneBounds: {
          min: { x: bounds.min.x, y: y0 - 2, z: bounds.min.z },
          max: { x: bounds.max.x + 1, y: y1 + 1, z: bounds.max.z + 1 },
        },
        location: center,
        maxDistance: Math.ceil(
          Math.hypot(
            (bounds.max.x - bounds.min.x + 1) / 2,
            (y1 - y0 + 1) / 2 + 2,
            (bounds.max.z - bounds.min.z + 1) / 2
          )
        ),
      });
      if (response.statusCode < 0) return empty;
      const data = response.data as
        | {
            entities?: Array<{
              typeId: string;
              location: { x: number; y: number; z: number };
              nameTag?: string;
              visual?: SceneEntity["visual"];
            }>;
            truncated?: boolean;
          }
        | undefined;
      const entities: SceneEntity[] = [];
      for (const e of data?.entities ?? []) {
        const p = e.location;
        if (
          !p ||
          ![p.x, p.y, p.z].every(Number.isFinite) ||
          p.x < bounds.min.x ||
          p.x >= bounds.max.x + 1 ||
          p.z < bounds.min.z ||
          p.z >= bounds.max.z + 1 ||
          p.y < y0 - 2 ||
          p.y > y1 + 1
        )
          continue;
        if (
          player &&
          e.typeId === "minecraft:player" &&
          Math.abs(p.x - player.x) < 0.5 &&
          Math.abs(p.y - player.y) < 2 &&
          Math.abs(p.z - player.z) < 0.5
        )
          continue;
        entities.push({
          ...p,
          typeId: e.typeId,
          ...(e.nameTag ? { name: e.nameTag } : {}),
          ...(e.visual ? { visual: e.visual } : {}),
        });
      }
      return {
        ...empty,
        entities: entities.slice(0, 64),
        truncated: data?.truncated === true || entities.length > 64,
      };
    } catch {
      return empty;
    }
  }
}
