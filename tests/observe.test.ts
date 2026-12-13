import { expect, spyOn, test } from "bun:test";
import type { AgentService } from "../src/agent/service.js";
import { LookTool } from "../src/tools/core/look.js";
import { ObserveTool } from "../src/tools/core/observe.js";

const native = {
  generation: "world-generation",
  tick: 250,
  captured_at: 12345,
  self: { agent_id: "builder" },
  camera: { eye: { x: 1, y: 2, z: 3 } },
  blocks: [],
  visible: [{ entity_id: "newly-visible" }],
  inventory: { selected_slot: 0, slots: [] },
  movement: { forward: true, backward: false },
};

test("image observation retains native state and refreshes after rendering", async () => {
  const order: string[] = [];
  const render = spyOn(LookTool.prototype, "execute").mockImplementation(
    async () => {
      order.push("image");
      return {
        success: true,
        data: { visible: [{ entity_id: "previously-visible" }] },
        images: [{ data: "image-data", mimeType: "image/png" }],
      };
    }
  );
  const tool = new ObserveTool({
    observe: async () => {
      order.push("snapshot");
      return { success: true, data: native };
    },
  } as unknown as AgentService);
  try {
    const plain = await tool.execute({ agent: "Builder", image: false });
    order.length = 0;
    const result = await tool.execute({ agent: "Builder" });
    expect(order).toEqual(["image", "snapshot"]);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject(plain.data!);
    expect(result.images).toHaveLength(1);
    const data = result.data as typeof native & {
      render: {
        started_at: number;
        completed_at: number;
        elapsed_ms: number;
      };
    };
    expect(data.render.completed_at).toBeGreaterThanOrEqual(
      data.render.started_at
    );
    expect(data.render.elapsed_ms).toBeGreaterThanOrEqual(0);
    expect(result.data).toMatchObject({
      render: {
        status: "available",
        atomic: false,
        snapshot_captured_after_render: true,
        view: { visible: [{ entity_id: "previously-visible" }] },
      },
    });
  } finally {
    render.mockRestore();
  }
});

test("optional rendering failure preserves a usable snapshot without private error details", async () => {
  const render = spyOn(LookTool.prototype, "execute").mockResolvedValue({
    success: false,
    message: "private renderer transport details",
  });
  const tool = new ObserveTool({
    observe: async () => ({ success: true, data: native }),
  } as unknown as AgentService);
  try {
    const result = await tool.execute({ agent: "Builder", image: true });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      ...native,
      render: { status: "unavailable" },
    });
    expect(result.images).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("private renderer");
  } finally {
    render.mockRestore();
  }
});

test("a rendered image cannot hide a failed fresh native observation", async () => {
  const render = spyOn(LookTool.prototype, "execute").mockResolvedValue({
    success: true,
    images: [{ data: "image-data", mimeType: "image/png" }],
  });
  const failure = { success: false, message: "AGENT_NOT_OWNED" };
  const tool = new ObserveTool({
    observe: async () => failure,
  } as unknown as AgentService);
  try {
    expect(await tool.execute({ agent: "Builder" })).toEqual(failure);
  } finally {
    render.mockRestore();
  }
});

test("glance returns one authorized observation and strips raw camera rays even when truncated", async () => {
  const calls: unknown[] = [];
  const rays = Array<number>(48 * 27 * 6).fill(0);
  const tool = new ObserveTool({
    observe: async (selector: unknown, profile: string) => {
      calls.push({ selector, profile });
      return {
        success: true,
        data: {
          ...native,
          camera: { ...native.camera, yaw: 0, pitch: 0 },
          visible: [],
          glance: { stride: 6, palette: ["private"], rays },
        },
      };
    },
  } as unknown as AgentService);
  const first = await tool.execute({ agent: "Builder", quality: "glance" });
  expect(calls).toEqual([
    { selector: { agent: "Builder" }, profile: "glance" },
  ]);
  expect(first.images?.[0]?.mimeType).toBe("image/png");
  expect(first.data).toMatchObject({
    tick: native.tick,
    render: {
      status: "available",
      atomic: false,
      snapshot_captured_after_render: false,
    },
  });
  expect(JSON.stringify(first.data)).not.toContain("private");
  rays.pop();
  const partial = await tool.execute({ agent: "Builder", quality: "glance" });
  expect(partial.images).toBeUndefined();
  expect(partial.data).toMatchObject({
    tick: native.tick,
    render: { status: "unavailable" },
  });
  expect(partial.data).not.toHaveProperty("glance");
});
