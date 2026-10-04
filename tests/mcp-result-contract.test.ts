import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { BlockQueryTool } from "../src/tools/core/block-query.js";
import { startHarness, type Harness } from "./helpers/harness.js";

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h?.stop();
});

describe("MCP tool result contract", () => {
  test("successful basic and modular tools expose structured results", async () => {
    const command = "setblock 7 64 7 minecraft:stone";
    const set = await h.client.callTool("execute_command", { command });
    expect(set.raw.result?.["isError"]).toBe(false);
    expect(set.raw.result?.["structuredContent"]).toMatchObject({
      success: true,
      data: { command, statusCode: 0 },
    });
    const get = await h.client.callTool("block_query", {
      op: "get",
      x: 7,
      y: 64,
      z: 7,
    });
    expect(get.raw.result?.["isError"]).toBe(false);
    expect(get.raw.result?.["structuredContent"]).toMatchObject({
      success: true,
      data: { block: "minecraft:stone" },
    });
    expect(get.text).toContain("minecraft:stone");
    const chat = await h.client.callTool("world", {
      action: "send_message",
      message: "hello",
    });
    expect(chat.raw.result?.["isError"]).toBe(false);
    expect(chat.raw.result?.["structuredContent"]).toMatchObject({
      success: true,
    });
  });

  test("command failures use the protocol flag and preserve command context", async () => {
    const out = await h.client.callTool("execute_command", { command: "" });
    expect(out.raw.result?.["isError"]).toBe(true);
    expect(out.raw.result?.["structuredContent"]).toMatchObject({
      success: false,
      data: { command: "", statusCode: -1 },
    });
  });

  test("command success counts survive the wire, including zero-effect failures", async () => {
    for (const count of [3, 0]) {
      const stub = spyOn(h.world, "executeTask").mockImplementationOnce(
        (task) => ({
          id: task.id,
          statusCode: 0,
          statusMessage: `Command reported ${count} successful operations`,
          data: { successCount: count },
        })
      );
      try {
        const out = await h.client.callTool("execute_command", {
          command: "testfor @e",
        });
        expect(out.raw.result?.["isError"]).toBe(count === 0);
        expect(out.raw.result?.["structuredContent"]).toMatchObject({
          success: count > 0,
          data: {
            command: "testfor @e",
            successCount: count,
            data: { successCount: count },
          },
        });
        expect(out.text).toContain(String(count));
      } finally {
        stub.mockRestore();
      }
    }
  });

  test("send_message propagates pack failures instead of claiming success", async () => {
    const stub = spyOn(h.world, "executeTask").mockImplementationOnce(
      (task) => ({
        id: task.id,
        statusCode: -1,
        statusMessage: "Chat is unavailable",
      })
    );
    try {
      const out = await h.client.callTool("world", {
        action: "send_message",
        message: "hello",
      });
      expect(out.raw.result?.["isError"]).toBe(true);
      expect(out.raw.result?.["structuredContent"]).toMatchObject({
        success: false,
      });
      expect(out.text).toContain("Chat is unavailable");
    } finally {
      stub.mockRestore();
    }
  });

  test("schema rejections and partial batches carry isError", async () => {
    const invalid = await h.client.callTool("block_query", { op: "get" });
    expect(invalid.raw.result?.["isError"]).toBe(true);
    // Required coordinates are rejected by the SDK before the handler runs;
    // only handler results carry the registered output envelope.
    expect(invalid.raw.result?.["structuredContent"]).toBeUndefined();
    const batch = await h.client.callTool("batch", {
      commands: ["say hello", ""],
    });
    expect(batch.raw.result?.["isError"]).toBe(true);
    expect(batch.raw.result?.["structuredContent"]).toMatchObject({
      success: false,
      data: { succeeded: 1, failed: 1, skipped: 0 },
    });
  });

  test("uncaught tool exceptions are protocol errors", async () => {
    const stub = spyOn(
      BlockQueryTool.prototype,
      "execute"
    ).mockRejectedValueOnce(new Error("contract test failure"));
    try {
      const out = await h.client.callTool("block_query", {
        op: "get",
        x: 0,
        y: 64,
        z: 0,
      });
      expect(out.raw.result?.["isError"]).toBe(true);
      expect(out.raw.result?.["structuredContent"]).toMatchObject({
        success: false,
        message: "Tool execution exception: contract test failure",
      });
    } finally {
      stub.mockRestore();
    }
  });

  test("schema validation failures are protocol errors", async () => {
    const out = await h.client.callTool("execute_command", { command: 123 });
    expect(out.raw.result?.["isError"]).toBe(true);
  });

  test("images remain content blocks without duplicating base64 in structuredContent", async () => {
    const stub = spyOn(
      BlockQueryTool.prototype,
      "execute"
    ).mockResolvedValueOnce({
      success: true,
      message: "Rendered",
      data: { width: 1 },
      images: [{ data: "aW1hZ2U=", mimeType: "image/png" }],
    });
    try {
      const out = await h.client.callTool("block_query", {
        op: "get",
        x: 0,
        y: 64,
        z: 0,
      });
      expect(out.raw.result?.["isError"]).toBe(false);
      expect(out.images).toEqual([{ data: "aW1hZ2U=", mimeType: "image/png" }]);
      expect(out.raw.result?.["structuredContent"]).toEqual({
        success: true,
        message: "Rendered",
        data: { width: 1 },
      });
    } finally {
      stub.mockRestore();
    }
  });

  test("disconnected basic and modular tools are protocol errors", async () => {
    await h.pack.stop();
    try {
      for (const [name, args] of [
        ["world", { action: "send_message", message: "hello" }],
        ["execute_command", { command: "say hello" }],
        ["block_query", { op: "get", x: 0, y: 64, z: 0 }],
      ] as const) {
        const out = await h.client.callTool(name, args);
        expect(out.raw.result?.["isError"]).toBe(true);
        expect(out.raw.result?.["structuredContent"]).toMatchObject({
          success: false,
        });
      }
    } finally {
      await h.pack.start();
    }
  });
});
