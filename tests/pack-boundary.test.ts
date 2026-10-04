import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { agentContext } from "../src/agent/context.js";
import { PackBridge, PackTaskError } from "../src/transport/pack-bridge.js";

async function fixture() {
  const bridge = new PackBridge(0, 150, 30, "127.0.0.1");
  bridge.start();
  const listener = (bridge as unknown as { httpServer: Server }).httpServer;
  if (!listener.listening) await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string")
    throw new Error("Missing listener address");
  const base = `http://127.0.0.1:${address.port}`;
  await fetch(`${base}/api/hello`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      packVersion: "test",
      worldName: "Boundary",
      localPlayer: null,
      players: [],
    }),
  });
  return { bridge, base, address };
}

describe("pack listener boundary", () => {
  test("defaults support Docker networking; explicit loopback reaches only the configured interface", async () => {
    const previous = process.env["PACK_BIND_HOST"];
    try {
      delete process.env["PACK_BIND_HOST"];
      expect(new PackBridge(0).bindHost).toBe("0.0.0.0");
      process.env["PACK_BIND_HOST"] = "127.0.0.1";
      expect(new PackBridge(0).bindHost).toBe("127.0.0.1");
    } finally {
      if (previous === undefined) delete process.env["PACK_BIND_HOST"];
      else process.env["PACK_BIND_HOST"] = previous;
    }
    const { bridge, base, address } = await fixture();
    try {
      expect(address.address).toBe("127.0.0.1");
      expect((await fetch(`${base}/api/status`)).ok).toBe(true);
      const compose = readFileSync(
        new URL("../docker-compose.vmware.yml", import.meta.url),
        "utf8"
      );
      expect(compose).toContain('PACK_BIND_HOST: "127.0.0.1"');
    } finally {
      bridge.stop();
    }
  });
});

describe("pack operation uncertainty", () => {
  for (const dispatched of [false, true]) {
    for (const cancelled of [false, true]) {
      test(`${cancelled ? "cancelled" : "timed out"} ${dispatched ? "after dispatch has unknown effects" : "before dispatch is not started"}`, async () => {
        const { bridge, base } = await fixture();
        try {
          const controller = new AbortController();
          const pending = agentContext
            .run(
              {
                controllerKey: "test",
                agentId: "",
                initialized: true,
                closed: false,
                signal: controller.signal,
              },
              () => bridge.runCommand("setblock 1 64 1 stone")
            )
            .catch((error: unknown) => error);
          let taskId: string | undefined;
          if (dispatched) {
            const polled = (await (await fetch(`${base}/api/poll`)).json()) as {
              tasks: Array<{ id: string }>;
            };
            expect(polled.tasks.length).toBe(1);
            taskId = polled.tasks[0]!.id;
          }
          if (cancelled) controller.abort();
          const error = await pending;
          expect(error).toBeInstanceOf(PackTaskError);
          expect(error).toMatchObject({
            outcome: dispatched ? "unknown" : "not_started",
            retryable: !dispatched,
            code: cancelled ? "REQUEST_CANCELLED" : "PACK_TASK_TIMEOUT",
          });
          if (taskId)
            await fetch(`${base}/api/results`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify([
                { id: taskId, statusCode: 0, statusMessage: "Late success" },
              ]),
            });
          const state = (await (await fetch(`${base}/api/status`)).json()) as {
            pendingCount: number;
            queueDepth: number;
          };
          expect(state.pendingCount).toBe(0);
          expect(state.queueDepth).toBe(0);
          const polled = (await (await fetch(`${base}/api/poll`)).json()) as {
            tasks: unknown[];
          };
          expect(polled.tasks).toEqual([]);
        } finally {
          bridge.stop();
        }
      });
    }
  }
});
