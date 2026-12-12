import { PackTaskError } from "../src/transport/pack-errors.js";
import { agentContext } from "../src/agent/context.js";
import { expect, test, describe } from "bun:test";
import {
  cameraBasis,
  lookAngles,
  renderFirstPerson,
  VIEW_STRIDE,
} from "../src/utils/render/first-person.js";
import { LookTool } from "../src/tools/core/look.js";
import type { World } from "../src/types/minecraft.js";

const close = (a: number, b: number) =>
  expect(Math.abs(a - b)).toBeLessThan(1e-6);

test("look rejects partial camera and aim coordinates before resolving a player", async () => {
  const tool = new LookTool();
  tool.setWorld({} as World);
  for (const args of [{ x: 1, y: 2 }, { look_at_x: 1 }]) {
    const result = await tool.execute(args);
    expect(result.success).toBe(false);
    expect(result.message).toContain("requires all three coordinates");
  }
});

describe("camera math (Minecraft yaw/pitch)", () => {
  test("yaw 0 faces south with west on the right", () => {
    const b = cameraBasis(0, 0);
    close(b.forward.z, 1);
    close(b.right.x, -1);
    close(b.up.y, 1);
  });

  test("yaw 180 faces north; positive pitch looks down", () => {
    close(cameraBasis(180, 0).forward.z, -1);
    expect(cameraBasis(0, 45).forward.y).toBeLessThan(0);
  });

  test("lookAngles inverts the basis", () => {
    const a = lookAngles({ x: 0, y: 0, z: 0 }, { x: -10, y: 0, z: 0 });
    close(a.yaw, 90); // west
    close(a.pitch, 0);
    const down = lookAngles({ x: 0, y: 10, z: 0 }, { x: 0, y: 0, z: 10 });
    close(down.pitch, 45);
  });
});

/** A 4×2 frame: left half stone at 3m, right half sky. */
function frame(): {
  width: number;
  height: number;
  palette: string[];
  rays: number[];
} {
  const rays: number[] = [];
  for (let j = 0; j < 2; j++)
    for (let i = 0; i < 4; i++)
      rays.push(...(i < 2 ? [1, 3, i, 64, 5, 30] : [0, 0, 0, 0, 0, 0]));
  return { width: 4, height: 2, palette: ["minecraft:stone"], rays };
}

describe("renderFirstPerson", () => {
  test("reports the crosshair block, block shares and sky", () => {
    const out = renderFirstPerson({
      eye: { x: 0, y: 65, z: 0 },
      yaw: 0,
      pitch: 0,
      tanX: 1,
      tanY: 0.5,
      maxDistance: 64,
      frame: frame(),
      title: "T",
    });
    expect(VIEW_STRIDE).toBe(6);
    expect(out.center).toBeNull(); // centre ray (2,1) is sky
    expect(out.blocks).toEqual([{ block: "stone", pct: 100 }]);
    // Only rays at/above the horizon count as sky: the top-right pair.
    expect(out.skyPct).toBe(25);
    expect(out.nearest).toBe(3);
  });

  test("entities behind a nearer block are hidden, others visible", () => {
    // Camera faces south (+Z). Screen-left is east (+X... right is west).
    const out = renderFirstPerson({
      eye: { x: 0, y: 65, z: 0 },
      yaw: 0,
      pitch: 0,
      tanX: 1,
      tanY: 0.5,
      maxDistance: 64,
      frame: {
        width: 96,
        height: 54,
        palette: ["minecraft:stone"],
        rays: Array.from({ length: 96 * 54 }, (_, i) =>
          i % 96 < 48 ? [1, 3, 0, 64, 5, 30] : [0, 0, 0, 0, 0, 0]
        ).flat(),
      },
      entities: [
        // Screen-left half has stone at 3m: a cow 10m out there is hidden.
        { typeId: "minecraft:cow", x: 5, y: 64.4, z: 10 },
        // Screen-right half is open sky: a zombie there is visible.
        { typeId: "minecraft:zombie", x: -5, y: 64.4, z: 10 },
        // Behind the camera: neither.
        { typeId: "minecraft:pig", x: 0, y: 64.4, z: -5 },
      ],
      title: "T",
    });
    expect(out.hidden.map((s) => s.entity.typeId)).toEqual(["minecraft:cow"]);
    expect(out.visible.map((s) => s.entity.typeId)).toEqual([
      "minecraft:zombie",
    ]);
  });
});

describe("LookTool", () => {
  test("player camera uses same-tick feet and rotation when available, falling back for older packs", async () => {
    for (const hasLocation of [true, false]) {
      const calls: string[] = [];
      const location = { x: 2, y: 64, z: 3 };
      const tool = new LookTool();
      tool.setWorld({
        getPlayers: async () => [
          {
            name: "Alex",
            query: async () => {
              calls.push("query");
              return {
                xRot: 6,
                yRot: 23,
                ...(hasLocation ? { location } : {}),
              };
            },
            getLocation: async () => {
              calls.push("getLocation");
              return location;
            },
          },
        ],
        blockQueryOp: async () => ({
          statusCode: 0,
          data: { palette: [], rays: [] },
        }),
      } as unknown as World);
      const result = await tool.execute({
        player_name: "Alex",
        quality: "low",
      });
      expect(result.data).toMatchObject({
        camera: { eye: { x: 2, y: 65.6, z: 3 }, pitch: 6, yaw: 23 },
      });
      expect(calls).toEqual(hasLocation ? ["query"] : ["query", "getLocation"]);
    }
  });

  test("needs a player or an explicit eye position", async () => {
    const world = {
      localPlayer: null,
      getPlayers: async () => [],
    } as unknown as World;
    const tool = new LookTool();
    tool.setWorld(world);
    const res = await tool.execute({});
    expect(res.success).toBe(false);
    expect(res.message).toContain("Pass x, y, z");
  });

  test("batches rows under the per-call ray cap", async () => {
    const calls: Array<{ rowStart?: number; rowEnd?: number; width?: number }> =
      [];
    const world = {
      localPlayer: null,
      getPlayers: async () => [],
      runCommand: async () => ({ statusCode: 0, statusMessage: "" }),
      blockQueryOp: async (a: {
        op?: string;
        rowStart?: number;
        rowEnd?: number;
        width?: number;
      }) => {
        if (a.op === "loaded")
          return {
            statusCode: 0,
            statusMessage: "",
            data: { loaded: true, checked: 1 },
          };
        calls.push(a);
        const n = (a.width ?? 0) * ((a.rowEnd ?? 0) - (a.rowStart ?? 0));
        return {
          statusCode: 0,
          statusMessage: "",
          data: {
            palette: [],
            rays: Array.from({ length: n * VIEW_STRIDE }, () => 0),
          },
        };
      },
    } as unknown as World;
    const tool = new LookTool();
    tool.setWorld(world);
    const res = await tool.execute({ x: 0, y: 70, z: 0, quality: "high" });
    expect(res.success).toBe(true);
    expect(res.images).toHaveLength(1);
    // 240×135 at ≤4096 rays/call → 17 rows per call → 8 calls.
    expect(calls).toHaveLength(8);
    expect(
      calls.every(
        (c) => (c.width ?? 0) * ((c.rowEnd ?? 0) - (c.rowStart ?? 0)) <= 4096
      )
    ).toBe(true);
    expect(calls[calls.length - 1]?.rowEnd).toBe(135);
  });
});

test("coordinate cameras avoid leases only for confirmed loaded regions", async () => {
  for (const ready of [true, false, undefined]) {
    const tool = new LookTool();
    const calls: string[] = [];
    const world = {
      getPlayers: async () => [],
      blockQueryOp: async (args) => {
        if (args.op === "loaded") {
          calls.push("probe");
          expect(args.from).toEqual({ x: -9, y: -64, z: -8 });
          expect(args.to).toEqual({ x: 7, y: -27, z: 8 });
          return {
            statusCode: 0,
            statusMessage: "",
            data: { loaded: calls.length > 1 ? true : ready },
          };
        }
        calls.push("view");
        return {
          statusCode: 0,
          statusMessage: "",
          data: {
            palette: [],
            rays: Array<number>(
              args.width! * (args.rowEnd! - args.rowStart!) * VIEW_STRIDE
            ).fill(0),
          },
        };
      },
      runCommand: async (cmd) => {
        calls.push(cmd.split(" ")[1]!);
        return { statusCode: 0, statusMessage: "" };
      },
    } satisfies Partial<World>;
    tool.setWorld(world as unknown as World);
    const result = await tool.execute({
      x: -0.5,
      y: -58.5,
      z: 0,
      distance: 8,
      quality: "low",
    });
    expect(result.success).toBe(true);
    expect(calls).toEqual(
      ready
        ? ["probe", "view", "view"]
        : ["probe", "add", "probe", "view", "view", "remove"]
    );
  }
});

test("short guarded cameras discard partial frames and drain reads before a leased retry", async () => {
  const render = async (mode: "ready" | "refused" | "missing" | "wide") => {
    const tool = new LookTool();
    const calls: string[] = [];
    let active = 0;
    const world = {
      supportsCompactReads: true,
      supportsGuardedViews: true,
      getPlayers: async () => [],
      blockQueryOp: async (a) => {
        if (a.op === "loaded") {
          calls.push("probe");
          return { statusCode: 0, statusMessage: "", data: { loaded: true } };
        }
        const guarded = !!a.guard;
        calls.push(guarded ? "guarded" : "view");
        const n = a.width! * (a.rowEnd! - a.rowStart!);
        const data = {
          palette: [] as string[],
          rays: [-n],
          stride: VIEW_STRIDE,
          rowStart: a.rowStart,
          rowEnd: a.rowEnd,
          guarded,
        };
        if (guarded && mode !== "ready") {
          if (a.rowStart !== 0)
            return {
              statusCode: 0,
              statusMessage: "",
              data: mode === "refused" ? { notReady: true } : {},
            };
          active++;
          await Bun.sleep(5);
          active--;
          data.palette = ["minecraft:stone"];
          data.rays = [1, 1, 0, 64, 0, 10, -(n - 1)];
        }
        return { statusCode: 0, statusMessage: "", data };
      },
      runCommand: async (command) => {
        calls.push(command.split(" ")[1]! + "-" + active);
        return { statusCode: 0, statusMessage: "" };
      },
    } satisfies Partial<World>;
    tool.setWorld(world as unknown as World);
    const result = await tool.execute({
      x: 0,
      y: 64,
      z: 0,
      distance: mode === "wide" ? 64 : 8,
      quality: "low",
    });
    expect(result.success).toBe(true);
    return { calls, images: result.images };
  };
  const ready = await render("ready");
  expect(ready.calls).toEqual(["guarded", "guarded"]);
  for (const mode of ["refused", "missing"] as const) {
    const retry = await render(mode);
    expect(retry.calls).toEqual([
      "guarded",
      "guarded",
      "add-0",
      "probe",
      "view",
      "view",
      "remove-0",
    ]);
    expect(retry.images).toEqual(ready.images);
  }
  expect((await render("wide")).calls).toEqual(["probe", "view", "view"]);
});

test("cancelled or unauthorized views never start a guarded fallback lease", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const world = {
    supportsGuardedViews: true,
    supportsCompactReads: true,
    getPlayers: async () => [],
    blockQueryOp: async (args) => {
      calls.push(args.op);
      controller.abort();
      return { statusCode: 0, statusMessage: "", data: { notReady: true } };
    },
    runCommand: async (command) => {
      calls.push(command);
      return { statusCode: 0, statusMessage: "" };
    },
  } satisfies Partial<World>;
  const args = { x: 0, y: 64, z: 0, distance: 8, quality: "low" } as const;
  const restricted = new LookTool(true);
  restricted.setWorld(world as unknown as World);
  expect((await restricted.execute(args)).success).toBe(false);
  expect(calls).toEqual([]);
  const tool = new LookTool();
  tool.setWorld(world as unknown as World);
  const result = await agentContext.run(
    {
      agentId: "a",
      controllerKey: "a",
      initialized: true,
      closed: false,
      signal: controller.signal,
    },
    () => tool.execute(args)
  );
  expect(result.success).toBe(false);
  expect(calls).toEqual(["view"]);
});

test("look splits only the timed-out strip and does not retry a world change", async () => {
  for (const code of ["PACK_TASK_TIMEOUT", "WORLD_CHANGED"]) {
    const tool = new LookTool();
    const batches: string[] = [];
    const world = {
      supportsCompactReads: true,
      blockQueryOp: async (args) => {
        if (args.op === "loaded")
          return { statusCode: 0, statusMessage: "", data: { loaded: true } };
        const { rowStart, rowEnd, width } = args;
        batches.push(rowStart + "-" + rowEnd);
        if (rowStart === 0 && rowEnd === 42)
          throw new PackTaskError("test", "unknown", code);
        return {
          statusCode: 0,
          statusMessage: "",
          data: {
            rowStart,
            rowEnd,
            stride: VIEW_STRIDE,
            palette: [],
            rays: [-width! * (rowEnd! - rowStart!)],
          },
        };
      },
    } satisfies Partial<World>;
    tool.setWorld(world as World);
    const result = await tool.execute({ x: 0, y: 65, z: 0, quality: "low" });
    if (code === "PACK_TASK_TIMEOUT") {
      expect(result.success).toBe(true);
      expect(batches.sort()).toEqual(["0-21", "0-42", "21-42", "42-54"]);
      expect(result.data).toMatchObject({ camera: { splitBatches: 1 } });
    } else {
      expect(result.success).toBe(false);
      expect(batches).not.toContain("0-21");
    }
  }
});
