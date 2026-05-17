/**
 * server-pack.ts — MCP server using the behavior-pack transport.
 *
 * Identical feature surface to server.ts (same tools, same MCP stdio transport)
 * but instead of socket-be / Minecraft /connect, a Bedrock behavior pack
 * automatically connects via HTTP polling (POST /api/hello, GET /api/poll,
 * POST /api/results, POST /api/event).
 *
 * Usage:
 *   bun src/server-pack.ts --port=8059
 *
 * The behavior pack in behavior-pack/ must be deployed to the BDS server.
 * It will connect automatically on world load — no /connect needed.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { PackBridge } from "./transport/pack-bridge.js";
import type { ToolCallResult } from "./types.js";

// Advanced Building tools
import { BuildCubeTool } from "./tools/advanced/building/build-cube.js";
import { BuildLineTool } from "./tools/advanced/building/build-line.js";
import { BuildSphereTool } from "./tools/advanced/building/build-sphere.js";
import { BuildParaboloidTool } from "./tools/advanced/building/build-paraboloid.js";
import { BuildHyperboloidTool } from "./tools/advanced/building/build-hyperboloid.js";
import { BuildCylinderTool } from "./tools/advanced/building/build-cylinder.js";
import { BuildTorusTool } from "./tools/advanced/building/build-torus.js";
import { BuildHelixTool } from "./tools/advanced/building/build-helix.js";
import { BuildEllipsoidTool } from "./tools/advanced/building/build-ellipsoid.js";
import { BuildRotateTool } from "./tools/advanced/building/build-rotate.js";
import { BuildTransformTool } from "./tools/advanced/building/build-transform.js";
import { BuildBezierTool } from "./tools/advanced/building/build-bezier.js";

// Core tools
import { AgentTool } from "./tools/core/agent.js";
import { WorldTool } from "./tools/core/world.js";
import { PlayerTool } from "./tools/core/player.js";
import { BlocksTool } from "./tools/core/blocks.js";
import { SystemTool } from "./tools/core/system.js";
import { CameraTool } from "./tools/core/camera.js";
import { SequenceTool } from "./tools/core/sequence.js";
import { SpawnTool } from "./tools/core/spawn.js";
import { BatchTool } from "./tools/core/batch.js";
import { SchematicTool } from "./tools/core/schematic.js";
import { ScanTool } from "./tools/core/scan.js";
import { MinecraftWikiTool } from "./tools/core/minecraft-wiki.js";

import type { BaseTool } from "./tools/base/tool.js";
import {
  initializeLocale,
  SupportedLocale,
} from "./utils/i18n/locale-manager.js";
import {
  optimizeBuildResult,
  optimizeCommandResult,
  checkResponseSize,
} from "./utils/token-optimizer.js";
import { SchemaToZodConverter } from "./utils/schema-converter.js";
import { enrichErrorWithHints } from "./utils/error-hints.js";

// socket-be type imports needed only for the cast in setSocketBEInstances
import type { World, Agent } from "socket-be";

function asDataRecord(
  data: ToolCallResult["data"]
): Record<string, unknown> | null {
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return null;
}

function readNumber(
  record: Record<string, unknown> | null,
  key: string
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" ? value : undefined;
}

class MinecraftPackMCPServer {
  private bridge: PackBridge;
  private tools: BaseTool[] = [];
  private mcpServer: McpServer;
  private port = 8059;
  private shuttingDown = false;

  constructor() {
    this.bridge = new PackBridge(this.port);
    this.mcpServer = new McpServer(
      { name: "minecraft-bedrock-pack-mcp", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
  }

  async start(port: number = 8059, locale?: SupportedLocale): Promise<void> {
    this.port = port;
    this.bridge = new PackBridge(port);

    initializeLocale(locale);
    await this.setupMCPServer();
    this.setupBridge();
  }

  private async setupMCPServer(): Promise<void> {
    this.initializeTools();
    this.registerBasicTools();
    this.registerModularTools();

    const transport = new StdioServerTransport();
    await this.mcpServer.connect(transport);
  }

  private setupBridge(): void {
    this.bridge.onConnect(() => {
      if (process.stdin.isTTY !== false) {
        console.error("Behavior pack connected — AI tools are now available.");
      }

      // Update all tools with the bridge's world/agent adapters
      this.updateToolsWithBridgeAdapters();

      void this.bridge.world
        .sendMessage("§a[MCP Server] Connected! AI tools are now available.")
        .catch(() => {});
    });

    this.bridge.onDisconnect(() => {
      if (process.stdin.isTTY !== false) {
        console.error("Behavior pack disconnected.");
      }
      this.tools.forEach((t) => t.setSocketBEInstances(null, null));
    });

    this.bridge.onPlayerJoin((name: string) => {
      if (process.stdin.isTTY !== false) {
        console.error(`Player joined: ${name}`);
      }
      void this.bridge.world
        .sendMessage(
          `§b[MCP Server] §fWelcome, ${name}! The AI assistant is available.`
        )
        .catch(() => {});
    });

    this.bridge.onPlayerLeave((name: string) => {
      if (process.stdin.isTTY !== false) {
        console.error(`Player left: ${name}`);
      }
    });

    this.bridge.start();

    if (process.stdin.isTTY !== false) {
      console.error(
        `PackBridge listening on port ${this.port} — deploy the behavior pack to connect.`
      );
    }
  }

  private updateToolsWithBridgeAdapters(): void {
    // The adapters are duck-type compatible with socket-be's World and Agent.
    // The cast is safe because all methods the tools call are implemented.
    const world = this.bridge.world as unknown as World;
    const agent = this.bridge.agent as unknown as Agent;
    this.tools.forEach((t) => t.setSocketBEInstances(world, agent));
  }

  private initializeTools(): void {
    this.tools = [
      new AgentTool(),
      new WorldTool(),
      new PlayerTool(),
      new BlocksTool(),
      new SystemTool(),
      new CameraTool(),
      new SequenceTool(),
      new SpawnTool(),
      new BatchTool(),
      new SchematicTool(),
      new ScanTool(),
      new MinecraftWikiTool(),
      new BuildCubeTool(),
      new BuildLineTool(),
      new BuildSphereTool(),
      new BuildCylinderTool(),
      new BuildParaboloidTool(),
      new BuildHyperboloidTool(),
      new BuildRotateTool(),
      new BuildTransformTool(),
      new BuildTorusTool(),
      new BuildHelixTool(),
      new BuildEllipsoidTool(),
      new BuildBezierTool(),
    ];

    const commandExecutor = (command: string): Promise<ToolCallResult> =>
      this.executeCommand(command);

    this.tools.forEach((t) => {
      t.setCommandExecutor(commandExecutor);
      t.setSocketBEInstances(null, null); // will be set when pack connects
    });

    const sequenceTool = this.tools.find((t) => t.name === "sequence") as
      | SequenceTool
      | undefined;
    if (sequenceTool) {
      const registry = new Map<string, BaseTool>();
      this.tools.forEach((t) => registry.set(t.name, t));
      sequenceTool.setToolRegistry(registry);
    }
  }

  private mcpText(text: string): { content: { type: "text"; text: string }[] } {
    return { content: [{ type: "text", text }] };
  }

  private disconnectedMessage(): string {
    return `Minecraft behavior pack is not connected. Deploy the behavior pack in BDS and ensure it can reach port ${this.port}.`;
  }

  private registerBasicTools(): void {
    this.mcpServer.registerTool(
      "send_message",
      {
        title: "Send Message",
        description:
          "Send a chat message to the connected Minecraft player. ALWAYS provide a message parameter.",
        inputSchema: {
          message: z
            .string()
            .describe("The text message to send to the player (REQUIRED)"),
        },
      },
      async ({ message }: { message: string }) => {
        if (!this.bridge.isConnected) {
          return this.mcpText(`❌ ${this.disconnectedMessage()}`);
        }
        try {
          await this.bridge.world.sendMessage(
            message || "Hello from MCP server!"
          );
          return this.mcpText("Message sent successfully");
        } catch (err) {
          return this.mcpText(`❌ ${enrichErrorWithHints(String(err))}`);
        }
      }
    );

    this.mcpServer.registerTool(
      "execute_command",
      {
        title: "Execute Command",
        description: "Execute a Minecraft command",
        inputSchema: {
          command: z.string().describe("The Minecraft command to execute"),
        },
      },
      async ({ command }: { command: string }) => {
        const result = await this.executeCommand(command);
        const dataRecord = asDataRecord(result.data);
        const statusCode = readNumber(dataRecord, "statusCode");
        const successCount = readNumber(dataRecord, "successCount");
        const error = dataRecord?.["error"];
        const statusMessage = dataRecord?.["statusMessage"];
        const cmd2 = dataRecord?.["command"];
        const optimized = optimizeCommandResult({
          ...(statusCode !== undefined ? { statusCode } : {}),
          ...(successCount !== undefined ? { successCount } : {}),
          ...(typeof error === "string" ? { error } : {}),
          ...(typeof statusMessage === "string" ? { statusMessage } : {}),
          ...(typeof cmd2 === "string" ? { command: cmd2 } : {}),
        });

        let text: string;
        if (result.success) {
          text = `✅ ${optimized.summary}`;
          if (optimized.details) {
            text += `\n\n${JSON.stringify(optimized.details, null, 2)}`;
          }
        } else {
          text = `❌ ${enrichErrorWithHints(result.message ?? "Command failed")}`;
        }
        const sizeWarn = checkResponseSize(text);
        if (sizeWarn) text += `\n\n${sizeWarn}`;
        return this.mcpText(text);
      }
    );
  }

  private registerModularTools(): void {
    const converter = new SchemaToZodConverter();

    this.tools.forEach((tool) => {
      const zodSchema = converter.convert(tool.inputSchema);

      this.mcpServer.registerTool(
        tool.name,
        {
          title: tool.name,
          description: tool.description,
          inputSchema: zodSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const result = await tool.execute(args);
            let text: string;

            if (result.success) {
              if (tool.name.startsWith("build_")) {
                const buildData = asDataRecord(result.data);
                const blocks = asDataRecord(buildData?.["blocks"] ?? null);
                const blocksLength = readNumber(blocks, "length");
                const stats = asDataRecord(
                  buildData?.["optimizationStats"] ?? null
                );
                const statsBefore = readNumber(stats, "before");
                const statsAfter = readNumber(stats, "after");
                const blocksPlaced = readNumber(buildData, "blocksPlaced");
                const buildTime = readNumber(buildData, "buildTime");
                const optimized = optimizeBuildResult({
                  success: result.success,
                  ...(result.message !== undefined
                    ? { message: result.message }
                    : {}),
                  data: {
                    ...(blocksPlaced !== undefined ? { blocksPlaced } : {}),
                    ...(blocksLength !== undefined
                      ? { blocks: { length: blocksLength } }
                      : {}),
                    ...(buildTime !== undefined ? { buildTime } : {}),
                    ...(statsBefore !== undefined || statsAfter !== undefined
                      ? {
                          optimizationStats: {
                            ...(statsBefore !== undefined
                              ? { before: statsBefore }
                              : {}),
                            ...(statsAfter !== undefined
                              ? { after: statsAfter }
                              : {}),
                          },
                        }
                      : {}),
                  },
                });
                text = `✅ ${optimized.message}`;
                if (optimized.summary) {
                  text += `\n\n📊 Summary:\n${JSON.stringify(optimized.summary, null, 2)}`;
                }
              } else {
                text =
                  result.message ?? `Tool ${tool.name} executed successfully`;
                if (result.data) {
                  const dataStr = JSON.stringify(result.data, null, 2);
                  const sizeWarn = checkResponseSize(dataStr);
                  if (sizeWarn) {
                    text += `\n\n${sizeWarn}`;
                    text += `\nData type: ${Array.isArray(result.data) ? `Array[${(result.data as unknown[]).length}]` : typeof result.data}`;
                  } else {
                    text += `\n\nData: ${dataStr}`;
                  }
                }
              }
            } else {
              text = `❌ ${enrichErrorWithHints(result.message ?? "Tool execution failed")}`;
              if (result.data) {
                text += `\n\nDetails:\n${JSON.stringify(result.data, null, 2)}`;
              }
            }

            return this.mcpText(text);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            const stack = error instanceof Error ? error.stack : undefined;
            return this.mcpText(
              `❌ Tool execution exception: ${msg}${stack ? `\n\nStack:\n${stack}` : ""}`
            );
          }
        }
      );
    });
  }

  async executeCommand(command: string): Promise<ToolCallResult> {
    if (!this.bridge.isConnected) {
      return { success: false, message: this.disconnectedMessage() };
    }
    try {
      const result = await this.bridge.runCommand(command);
      const failed = result.statusCode < 0;
      return {
        success: !failed,
        message: failed
          ? `Command failed (status ${result.statusCode}): ${result.statusMessage || "unknown error"}`
          : result.statusMessage || "Command executed successfully",
        data: result,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.toLowerCase().includes("timeout") ||
        msg.toLowerCase().includes("not connected")
      ) {
        return {
          success: false,
          message: `${msg}. ${this.disconnectedMessage()}`,
        };
      }
      return { success: false, message: `Command execution failed: ${msg}` };
    }
  }

  async shutdown(signal: string): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (process.stdin.isTTY !== false) {
      console.error(`Received ${signal}, shutting down…`);
    }
    this.bridge.stop();
    process.exit(0);
  }
}

// ── Entry point ────────────────────────────────────────────────────────────────

const server = new MinecraftPackMCPServer();

const getPort = (): number => {
  const arg = process.argv.find((a) => a.startsWith("--port="));
  if (arg) {
    const v = parseInt(arg.split("=")[1] ?? "", 10);
    if (!isNaN(v) && v > 0 && v <= 65535) return v;
  }
  return 8059;
};

const getLocale = (): SupportedLocale | undefined => {
  const arg = process.argv.find((a) => a.startsWith("--lang="));
  if (arg) {
    const lang = arg.split("=")[1];
    if (lang === "ja" || lang === "en") return lang;
  }
  return undefined;
};

void server.start(getPort(), getLocale());

process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", err);
});
process.on("SIGINT", () => void server.shutdown("SIGINT"));
process.on("SIGTERM", () => void server.shutdown("SIGTERM"));
