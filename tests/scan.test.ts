import { FakeWorld } from "./helpers/fake-world.js";
import { describe, expect, test } from "bun:test";
import { ScanTool } from "../src/tools/core/scan.js";
import { ScanSnapshots } from "../src/scan/snapshots.js";
import { agentContext, type AgentContext } from "../src/agent/context.js";
import type {
  World,
  BlockQueryOpArgs,
  Vector3,
} from "../src/types/minecraft.js";
import type { SurfaceObservation } from "../src/scan/types.js";

const bounds = { min: { x: 8, y: 65, z: 8 }, max: { x: 9, y: 67, z: 9 } };
function fixture(roofSize = 3) {
  const calls: BlockQueryOpArgs[] = [];
  const changes = new Map<string, string | null>();
  const terrain = new Map<
    string,
    { y: number; groundY?: number; groundBlock?: string }
  >();
  let playerQuery: {
    yRot: number;
    xRot: number;
    dimension?: string;
    location?: Vector3;
  } = {
    yRot: 0,
    xRot: 0,
    dimension: "minecraft:overworld",
    location: { x: -0.5, y: 65, z: 2.5 },
  };
  const world = {
    runCommand: async () => ({
      statusCode: -1,
      statusMessage: "No lease in fake",
    }),
    getPlayers: async () => [{ name: "Alice", query: async () => playerQuery }],
    blockQueryOp: async (a: BlockQueryOpArgs) => {
      calls.push(a);
      if (a.op === "heightmap")
        return {
          statusCode: 0,
          statusMessage: "",
          data: {
            columns: (a.columns ?? []).map((c) => {
              const roof =
                c.x >= 0 && c.x < roofSize && c.z >= 0 && c.z < roofSize;
              return {
                ...c,
                y: roof ? 70 : 64,
                blockName: roof
                  ? "minecraft:oak_planks"
                  : "minecraft:grass_block",
                ...terrain.get(`${c.x},${c.z}`),
              };
            }),
          },
        };
      return {
        statusCode: 0,
        statusMessage: "",
        data: {
          blocks: (a.locations ?? []).map((p) => {
            const key = `${p.x},${p.y},${p.z}`;
            const block = changes.has(key)
              ? changes.get(key)!
              : p.y <= 64
                ? "minecraft:stone"
                : "minecraft:air";
            return { ...p, block, loaded: block !== null, states: {} };
          }),
        },
      };
    },
  } as unknown as World;
  const tool = new ScanTool();
  tool.setWorld(world);
  return {
    tool,
    world,
    calls,
    changes,
    terrain,
    setPlayer: (q: typeof playerQuery) => {
      playerQuery = q;
    },
  };
}
function data(result: { data?: unknown }): Record<string, unknown> {
  return result.data as Record<string, unknown>;
}
const context = (principal: string, controllerKey: string): AgentContext => ({
  access: { role: "admin", principal },
  controllerKey,
  agentId: "",
  initialized: true,
  closed: false,
});

describe("scan task contract", () => {
  test("survey exposes compact candidates/sites and annotated images", async () => {
    const f = fixture();
    const r = await f.tool.execute({
      action: "survey",
      bounds: { min: { x: -2, z: -2 }, max: { x: 12, z: 12 } },
      footprint: { width: 3, depth: 3, height: 4 },
    });
    expect(r.success).toBe(true);
    expect(r.images).toHaveLength(1);
    expect(r.message).toContain("heuristic");
    expect(r.message).toContain("unvalidated");
    expect(r.message).toContain("minecraft:oak_planks");
    expect(r.message).toContain("Coverage:");
    expect(data(r).coverage).toMatchObject({
      complete: true,
      requested: 225,
      unknown: 0,
    });
    expect(data(r).columns).toBeUndefined();
  });
  test("explicit player uses exact identity and same-tick dimension/location", async () => {
    const f = fixture();
    const r = await f.tool.execute({
      action: "survey",
      target: { player_name: "Alice" },
      radius: 1,
      render: { format: "text" },
    });
    expect(r.success).toBe(true);
    expect(data(r).bounds).toEqual({
      min: { x: -2, z: 1 },
      max: { x: 0, z: 3 },
    });
    expect(r.images).toBeUndefined();
    expect(r.message).toContain("RELIEF");
    expect(
      (
        await f.tool.execute({
          action: "survey",
          target: { player_name: "Unknown" },
        })
      ).success
    ).toBe(false);
  });
  test("unconfirmed/non-Overworld player cannot trigger terrain reads", async () => {
    for (const dimension of [undefined, "minecraft:nether"]) {
      const f = fixture();
      f.setPlayer({
        yRot: 0,
        xRot: 0,
        ...(dimension ? { dimension } : {}),
        location: { x: 0, y: 65, z: 0 },
      });
      const r = await f.tool.execute({
        action: "survey",
        target: { player_name: "Alice" },
      });
      expect(r.success).toBe(false);
      expect(f.calls).toHaveLength(0);
    }
  });
  test("historical surface and volume re-renders do not reread the world", async () => {
    const f = fixture();
    for (const initial of [
      { action: "survey", target: { x: 0, z: 0 }, radius: 2 },
      { action: "inspect", bounds },
    ]) {
      const first = await f.tool.execute(initial);
      const before = f.calls.length;
      const second = await f.tool.execute({
        action: "inspect",
        snapshot_id: data(first).snapshot_id,
        render: { views: ["top", "iso"] },
      });
      expect(second.success).toBe(true);
      expect(second.images).toHaveLength(2);
      expect(f.calls).toHaveLength(before);
      expect(data(second).historical).toBe(true);
      expect(data(second).readCalls).toBe(0);
      expect(second.message).toContain("Historical snapshot");
    }
  });
  test("candidate inspection makes a fresh volume read below the roof", async () => {
    const f = fixture();
    const survey = await f.tool.execute({
      action: "survey",
      target: { x: 1, z: 1 },
      radius: 5,
    });
    const candidates = data(survey).candidates as Array<{
      id: string;
      kind: string;
    }>;
    const candidate = candidates.find((c) => c.kind === "construction")!;
    const before = f.calls.length;
    const inspected = await f.tool.execute({
      action: "inspect",
      snapshot_id: data(survey).snapshot_id,
      candidate_id: candidate.id,
      render: { format: "text" },
    });
    expect(inspected.success).toBe(true);
    expect(f.calls.length).toBeGreaterThan(before);
    expect(data(inspected).historical).toBe(false);
    expect((data(inspected).bounds as typeof bounds).min.y).toBeLessThan(64);
    expect(inspected.message).toContain("inferred");
  });
  test("a cut outside the volume is refused before anything is read", async () => {
    const f = fixture();
    const survey = await f.tool.execute({
      action: "survey",
      target: { x: 1, z: 1 },
      radius: 5,
    });
    const candidates = data(survey).candidates as Array<{
      id: string;
      kind: string;
    }>;
    const before = f.calls.length;
    for (const volume of [
      { bounds },
      {
        snapshot_id: data(survey).snapshot_id,
        candidate_id: candidates.find((c) => c.kind === "construction")!.id,
      },
    ]) {
      const refused = await f.tool.execute({
        action: "inspect",
        ...volume,
        render: { cut_y: 300 },
      });
      expect(refused.success).toBe(false);
      expect(refused.message).toContain("cut_y must be within");
    }
    expect(f.calls).toHaveLength(before);
  });
  test("a distant low column cannot push a local inspection over the volume cap", async () => {
    const f = fixture(16);
    f.terrain.set("-2,0", { y: -60 });
    const survey = await f.tool.execute({
      action: "survey",
      bounds: { min: { x: -2, z: -2 }, max: { x: 17, z: 17 } },
      render: { format: "text" },
    });
    const candidates = data(survey).candidates as Array<{
      id: string;
      kind: string;
    }>;
    const inspected = await f.tool.execute({
      action: "inspect",
      snapshot_id: data(survey).snapshot_id,
      candidate_id: candidates.find((c) => c.kind === "construction")!.id,
      render: { format: "text" },
    });
    expect(inspected.success).toBe(true);
    expect(data(inspected).bounds).toEqual({
      min: { x: -1, y: 54, z: -1 },
      max: { x: 16, y: 71, z: 16 },
    });
    expect(data(inspected).coverage).toMatchObject({
      requested: 5832,
      complete: true,
    });
    expect(inspected.message).toContain("explicit bounds");
  });
  test("inspection includes ground under the local margin and clamps at world bottom", async () => {
    const f = fixture();
    f.terrain.set("3,3", {
      y: -50,
      groundY: -64,
      groundBlock: "minecraft:bedrock",
    });
    const survey = await f.tool.execute({
      action: "survey",
      target: { x: 1, z: 1 },
      radius: 4,
      render: { format: "text" },
    });
    const candidates = data(survey).candidates as Array<{
      id: string;
      kind: string;
    }>;
    const inspected = await f.tool.execute({
      action: "inspect",
      snapshot_id: data(survey).snapshot_id,
      candidate_id: candidates.find((c) => c.kind === "construction")!.id,
      render: { format: "text" },
    });
    expect(inspected.success).toBe(true);
    expect(data(inspected).bounds).toMatchObject({ min: { y: -64 } });
  });
  test("site validation ignores historical snapshots and observes later obstruction", async () => {
    const f = fixture();
    const first = await f.tool.execute({ action: "validate_site", bounds });
    expect(first.success).toBe(true);
    expect(data(first).status).toBe("clear");
    f.changes.set("8,66,8", "minecraft:oak_planks");
    const second = await f.tool.execute({ action: "validate_site", bounds });
    expect(second.success).toBe(true);
    expect(data(second).status).toBe("blocked");
    expect(second.message).toContain("Site status: blocked");
  });
  test("large logical exclusions are allowed and survey constraints fail before reads", async () => {
    const f = fixture();
    const excluded = {
      min: { x: 100, y: -64, z: 100 },
      max: { x: 1000, y: 319, z: 1000 },
    };
    const result = await f.tool.execute({
      action: "validate_site",
      bounds,
      exclude: [excluded],
      setback: 2,
    });
    expect(data(result).status).toBe("clear");
    const before = f.calls.length;
    const invalid = await f.tool.execute({
      action: "survey",
      target: { x: 0, z: 0 },
      side: "east",
    });
    expect(invalid.success).toBe(false);
    expect(f.calls).toHaveLength(before);
  });
  test("validation distinguishes enclosing read coverage from required-cell coverage", async () => {
    const f = fixture();
    // This unread block is below the surrounding margin, outside the foundation.
    f.changes.set("7,64,7", null);
    const result = await f.tool.execute({
      action: "validate_site",
      bounds,
      clearance: 1,
    });
    expect(result.success).toBe(true);
    expect(data(result)).toMatchObject({
      status: "clear",
      readCoverage: {
        requested: 80,
        observed: 79,
        unknown: 1,
        complete: false,
      },
      coverage: { requested: 68, observed: 68, unknown: 0, complete: true },
    });
    expect(result.message).toContain("Enclosing read-box coverage: 79/80");
    expect(result.message).toContain("Required-cell coverage: 68/68");
  });
  test("entities are captured once and preserved in historical renders", async () => {
    const f = fixture();
    let entityCalls = 0;
    f.world.entityOp = async () => {
      entityCalls++;
      return {
        statusCode: 0,
        statusMessage: "",
        data: {
          entities: [
            {
              typeId: "minecraft:cow",
              location: { x: 8.5, y: 65, z: 8.5 },
              visual: { yaw: 90 },
            },
            { typeId: "minecraft:pig", location: { x: 100, y: 65, z: 100 } },
          ],
        },
      };
    };
    const first = await f.tool.execute({ action: "inspect", bounds });
    expect(data(first).entities).toEqual([
      { typeId: "minecraft:cow", x: 8.5, y: 65, z: 8.5, visual: { yaw: 90 } },
    ]);
    const second = await f.tool.execute({
      action: "inspect",
      snapshot_id: data(first).snapshot_id,
      render: { views: ["iso", "top"] },
    });
    expect(second.success).toBe(true);
    expect(data(second).entities).toEqual(data(first).entities);
    expect(entityCalls).toBe(1);
    expect(first.message).toContain(
      "Entities captured after blocks: 1 minecraft:cow"
    );
    expect(first.message).not.toContain('"visual"');
  });
  test("unknown envelope cannot be clear and stays visibly unknown in inspect", async () => {
    const f = fixture();
    f.changes.set("8,66,8", null);
    const validated = await f.tool.execute({ action: "validate_site", bounds });
    expect(data(validated).status).toBe("unknown");
    const inspected = await f.tool.execute({
      action: "inspect",
      bounds,
      render: { format: "plans" },
    });
    expect(inspected.success).toBe(true);
    expect(data(inspected).coverage).toMatchObject({
      unknown: 1,
      complete: false,
    });
    expect(inspected.message).toContain("unknown");
    expect(inspected.message).toContain("!");
  });
  test("snapshot handles reject another principal/controller and reconnect", async () => {
    const f = fixture();
    const first = await agentContext.run(context("a", "1"), () =>
      f.tool.execute({ action: "inspect", bounds })
    );
    const args = { action: "inspect", snapshot_id: data(first).snapshot_id };
    for (const c of [context("b", "1"), context("a", "2")])
      expect(
        (await agentContext.run(c, () => f.tool.execute(args))).success
      ).toBe(false);
    f.tool.setWorld(f.world);
    expect(
      (await agentContext.run(context("a", "1"), () => f.tool.execute(args)))
        .success
    ).toBe(false);
  });
  test("in-flight capture is rejected across reconnect", async () => {
    const f = fixture();
    const original = f.world.blockQueryOp.bind(f.world);
    f.world.blockQueryOp = async (a) => {
      const r = await original(a);
      f.tool.setWorld(f.world);
      return r;
    };
    const r = await f.tool.execute({ action: "inspect", bounds });
    expect(r.success).toBe(false);
    expect(r.message).toContain("connection changed");
  });
});

test("snapshot cache expires and bounds entry count and aggregate cells", () => {
  let now = 0;
  const cache = new ScanSnapshots(() => now, 2, 3, 30);
  const observation: SurfaceObservation = {
    kind: "surface",
    dimension: "minecraft:overworld",
    bounds: { min: { x: 0, z: 0 }, max: { x: 0, z: 0 } },
    resolution: 1,
    coverage: { requested: 1, observed: 1, unknown: 0, complete: true },
    capture: { startedAt: 0, completedAt: 0 },
    readCalls: 1,
    columns: [],
  };
  const a = cache.put("owner", observation);
  const b = cache.put("owner", observation);
  cache.put("owner", observation);
  expect(() => cache.get("owner", a.id)).toThrow();
  expect(cache.get("owner", b.id)).toBe(b);
  cache.put("owner", {
    ...observation,
    coverage: { ...observation.coverage, requested: 3 },
  });
  expect(() => cache.get("owner", b.id)).toThrow();
  const c = cache.put("owner", observation);
  now = 30;
  expect(() => cache.get("owner", c.id)).toThrow();
});

test("scan bounds exclude nearby entities before the 64-entry query cap", async () => {
  const f = fixture();
  const fake = new FakeWorld();
  fake.entities = Array.from({ length: 67 }, (_, i) => ({
    id: String(i),
    nameTag: String(i),
    typeId: "minecraft:cow",
    tags: [],
    location: { x: i === 66 ? 9.5 : 10, y: 66, z: 9 },
  }));
  f.world.entityOp = async (args) =>
    fake.executeTask({ type: "entityOp", id: "scene", ...args });
  const r = await f.tool.execute({
    action: "inspect",
    bounds,
    render: { format: "text" },
  });
  expect(r.success).toBe(true);
  expect(data(r).entities).toMatchObject([{ name: "66", x: 9.5 }]);
  expect(r.message).not.toContain("(truncated)");
});
