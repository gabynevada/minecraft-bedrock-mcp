import { GoalService } from "./controller/goals.js";
import { AgentGoalTool } from "./tools/core/agent-goal.js";
import { JobService } from "./jobs/service.js";
import { JobsTool } from "./tools/core/jobs.js";
import { httpLifecycleFromEnv } from "./transport/mcp-http-config.js";
import { z } from "zod";
import { AgentService } from "./agent/service.js";
import { ObserveTool } from "./tools/core/observe.js";
import { AgentTool } from "./tools/core/agent.js";
import { agentContext, type AgentContext } from "./agent/context.js";
/**
 * server-pack.ts — MCP server using the behavior-pack transport.
 *
 * Same feature surface as before (same tools, same token-optimization /
 * error-hint / response-formatting behavior) but the MCP transport is now
 * Streamable HTTP instead of stdio, and the bridge runs as a long-lived
 * service. A Bedrock behavior pack still connects automatically via HTTP
 * polling (POST /api/hello, GET /api/poll, POST /api/results, POST /api/event)
 * against the PackBridge HTTP port.
 *
 * Two listeners run in one process:
 *   - PackBridge      on  --port=        (default 8059) — behavior-pack API
 *   - MCP HTTP server on  --mcp-port=    (default 8060) — Streamable HTTP MCP
 *
 * Each MCP request gets a fresh McpServer (created by McpHttpServer),
 * but every request shares the SAME PackBridge singleton and
 * the SAME tool instances, so all agents collaboratively drive one world.
 *
 * Usage:
 *   MCP_BRIDGE_TOKEN=… bun src/server-pack.ts --port=8059 --mcp-port=8060
 *
 * The behavior pack in behavior-pack/ must be deployed to the BDS server.
 * It will connect automatically on world load — no /connect needed.
 */

import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";

import { PackBridge } from "./transport/pack-bridge.js";
import { McpHttpServer, type AgentCredentials } from "./transport/mcp-http.js";
import type { ToolCallResult } from "./types.js";

import { BuildShapeTool } from "./tools/advanced/building/build-shape.js";

// Core tools
import { ExecuteCommandTool } from "./tools/core/execute-command.js";
import { WorldTool } from "./tools/core/world.js";
import { PlayerTool } from "./tools/core/player.js";
import { BlocksTool } from "./tools/core/blocks.js";
import { SystemTool } from "./tools/core/system.js";
import { CameraTool } from "./tools/core/camera.js";
import { SequenceTool } from "./tools/core/sequence.js";
import { BatchTool } from "./tools/core/batch.js";
import { SchematicTool } from "./tools/core/schematic.js";
import { ScanTool } from "./tools/core/scan.js";
import { LookTool } from "./tools/core/look.js";
import { MinecraftWikiTool } from "./tools/core/minecraft-wiki.js";
import { EffectsTool } from "./tools/core/effects.js";
import { EntitiesTool } from "./tools/core/entities.js";
import { BlockQueryTool } from "./tools/core/block-query.js";
import { BiomeTool } from "./tools/core/biome.js";
import { SoundsTool } from "./tools/core/sounds.js";
import { PersistentDataTool } from "./tools/core/persistent-data.js";

import { nativeObjectSchema, type BaseTool } from "./tools/base/tool.js";
import {
  initializeLocale,
  SupportedLocale,
} from "./utils/i18n/locale-manager.js";
import {
  optimizeBuildResult,
  checkResponseSize,
} from "./utils/token-optimizer.js";
import { SchemaToZodConverter } from "./utils/schema-converter.js";
import { enrichErrorWithHints } from "./utils/error-hints.js";

// Local Minecraft type surface (replaces the removed `socket-be` package).
// Used only for the structural cast in updateToolsWithBridgeAdapters.
import type { World } from "./types/minecraft.js";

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

export class MinecraftPackMCPServer {
  private bridge: PackBridge;
  private tools: BaseTool[] = [];
  private gameplayTools: BaseTool[] = [];
  private agents!: AgentService;
  private goals!: GoalService;
  private mcpHttp: McpHttpServer | null = null;
  private port = 8059;
  private shuttingDown = false;

  constructor() {
    this.bridge = new PackBridge(this.port);
  }

  async start(
    port: number,
    mcpPort: number,
    token: string,
    locale?: SupportedLocale,
    allowedHosts?: string[],
    allowedOrigins?: string[],
    agentCredentials?: AgentCredentials
  ): Promise<void> {
    this.port = port;
    this.bridge = new PackBridge(port);

    this.agents = new AgentService(this.bridge);
    this.goals = new GoalService(this.agents);
    initializeLocale(locale);

    // Build the shared tool set ONCE; all MCP requests delegate to it.
    this.initializeTools();

    // Start the Streamable HTTP MCP listener. registerTools is invoked once
    // per request with a fresh McpServer; register the authenticated role
    // tool set, delegating to shared services and one world bridge.
    this.mcpHttp = new McpHttpServer({
      ...httpLifecycleFromEnv(),
      port: mcpPort,
      token,
      agentCredentials:
        agentCredentials ??
        (JSON.parse(
          process.env["MCP_AGENT_CREDENTIALS"] ?? "{}"
        ) as AgentCredentials),
      registerTools: (mcp, context): void =>
        this.registerAllTools(mcp, context),
      onControllerOpened: (context) => this.agents.opened(context),
      onControllerClosed: (context) => this.agents.closed(context),
      ...(allowedHosts ? { allowedHosts } : {}),
      ...(allowedOrigins ? { allowedOrigins } : {}),
    });
    this.agents.start();
    this.setupBridge();
    this.mcpHttp.start();
  }

  private setupBridge(): void {
    this.bridge.onConnect(() => {
      console.error("Behavior pack connected — AI tools are now available.");

      // Update all (shared) tools with the bridge's world adapter.
      this.updateToolsWithBridgeAdapters();
      void this.agents.sync();

      void this.bridge.world
        .sendMessage("§a[MCP Server] Connected! AI tools are now available.")
        .catch(() => {});
    });

    this.bridge.onDisconnect(() => {
      console.error("Behavior pack disconnected.");
      [...this.tools, ...this.gameplayTools].forEach((t) =>
        t.setSocketBEInstances(null)
      );
    });

    this.bridge.onPlayerJoin((name: string) => {
      console.error(`Player joined: ${name}`);
      void this.bridge.world
        .sendMessage(
          `§b[MCP Server] §fWelcome, ${name}! The AI assistant is available.`
        )
        .catch(() => {});
    });

    this.bridge.onPlayerLeave((name: string) => {
      console.error(`Player left: ${name}`);
    });

    this.bridge.start();

    console.error(
      `PackBridge listening on port ${this.port} — deploy the behavior pack to connect.`
    );
  }

  private updateToolsWithBridgeAdapters(): void {
    // The adapter is duck-type compatible with the local World type
    // surface. The cast is safe because all methods the tools call are
    // implemented by the pack adapter.
    const world = this.bridge.world as unknown as World;
    [...this.tools, ...this.gameplayTools].forEach((t) =>
      t.setSocketBEInstances(world)
    );
  }

  private initializeTools(): void {
    const jobs = new JobService(this.bridge, this.agents);
    this.tools = [
      new AgentTool(this.agents),
      new AgentGoalTool(this.goals),
      new JobsTool(jobs),
      new ExecuteCommandTool(),
      new WorldTool(),
      new PlayerTool(),
      new BlocksTool(),
      new SystemTool(),
      new CameraTool(),
      new SequenceTool(),
      new BatchTool(),
      new SchematicTool(),
      new ScanTool(),
      new LookTool(),
      new MinecraftWikiTool(),
      new EffectsTool(),
      new EntitiesTool(),
      new BlockQueryTool(),
      new BiomeTool(),
      new SoundsTool(),
      new PersistentDataTool(),
      new BuildShapeTool(),
    ];

    this.gameplayTools = [
      new AgentTool(this.agents, true),
      new AgentGoalTool(this.goals),
      new ObserveTool(this.agents),
      new JobsTool(jobs, true),
    ];

    const commandExecutor = (command: string): Promise<ToolCallResult> =>
      this.executeCommand(command);

    this.tools.forEach((t) => {
      t.setCommandExecutor(commandExecutor);
      t.setBatchExecutor((commands, stop) => jobs.commands(commands, stop));
      if (t instanceof PlayerTool)
        t.setSelfResolver((selector) => this.agents.self(selector));
      if (t instanceof LookTool)
        t.setSelfResolver((selector) => this.agents.selfState(selector));
      t.setSocketBEInstances(null); // will be set when pack connects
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

  private mcpResult(text: string, result: ToolCallResult): CallToolResult {
    return {
      isError: !result.success,
      structuredContent: {
        success: result.success,
        ...(result.message !== undefined ? { message: result.message } : {}),
        ...(result.data !== undefined ? { data: result.data } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
      },
      content: [
        { type: "text", text },
        ...(result.images ?? []).map((img) => ({
          type: "image" as const,
          data: img.data,
          mimeType: img.mimeType,
        })),
      ],
    };
  }

  private disconnectedMessage(): string {
    return `Minecraft behavior pack is not connected. Deploy the behavior pack in BDS and ensure it can reach port ${this.port}.`;
  }

  /**
   * Register the authenticated role's tool set onto the supplied McpServer. Called once per new
   * MCP request by McpHttpServer. The McpServer is per-request; `this.tools`
   * and `this.bridge` are shared singletons, so handlers naturally share state.
   */
  private registerAllTools(mcp: McpServer, context: AgentContext): void {
    this.registerModularTools(mcp, context);
  }

  private registerModularTools(mcp: McpServer, context: AgentContext): void {
    const converter = new SchemaToZodConverter();

    const registered =
      context.access?.role === "agent" ? this.gameplayTools : this.tools;
    registered.forEach((tool) => {
      const zodSchema = converter.convert(tool.inputSchema);

      mcp.registerTool(
        tool.name,
        {
          title: tool.name,
          description: tool.description,
          inputSchema: tool.nativeInputSchema
            ? nativeObjectSchema(tool.nativeInputSchema)
            : ["agent", "observe", "agent_goal"].includes(tool.name)
              ? z.object(zodSchema).strict()
              : z.object(zodSchema),
        },
        async (args: Record<string, unknown>, requestContext) => {
          try {
            const result = await agentContext.run(
              { ...context, signal: requestContext.mcpReq.signal },
              () => tool.execute(args)
            );
            let text: string;

            if (result.success) {
              if (
                tool.name === "build_shape" &&
                args["action"] !== "describe"
              ) {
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

            return this.mcpResult(text, result);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            const stack = error instanceof Error ? error.stack : undefined;
            return this.mcpResult(
              `❌ Tool execution exception: ${msg}${stack ? `\n\nStack:\n${stack}` : ""}`,
              { success: false, message: `Tool execution exception: ${msg}` }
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
      const successCount = readNumber(
        asDataRecord(result.data),
        "successCount"
      );
      const failed = result.statusCode < 0 || successCount === 0;
      return {
        success: !failed,
        message: failed
          ? `Command failed (status ${result.statusCode}${successCount !== undefined ? `, successCount ${successCount}` : ""}): ${result.statusMessage || "unknown error"}`
          : result.statusMessage || "Command executed successfully",
        data: {
          ...result,
          command,
          ...(successCount !== undefined ? { successCount } : {}),
        },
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
    console.error(`Received ${signal}, shutting down…`);
    await this.teardown();
    process.exit(0);
  }

  /**
   * Stop both listeners without exiting the process. Used by the integration
   * harness (where `process.exit` would kill the test runner) and by the
   * in-process `--auto-test` mode.
   */
  async stopForTest(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    await this.teardown();
  }

  private async teardown(): Promise<void> {
    if (this.mcpHttp) {
      await this.mcpHttp.stop();
    }
    await this.goals.stop();
    await this.agents.stop();
    this.bridge.stop();
  }
}

// ── Entry point ────────────────────────────────────────────────────────────────

const getPort = (): number => {
  const arg = process.argv.find((a) => a.startsWith("--port="));
  if (arg) {
    const v = parseInt(arg.split("=")[1] ?? "", 10);
    if (!isNaN(v) && v > 0 && v <= 65535) return v;
  }
  return 8059;
};

const getMcpPort = (): number => {
  // CLI flag wins over env, env over default.
  const arg = process.argv.find((a) => a.startsWith("--mcp-port="));
  if (arg) {
    const v = parseInt(arg.split("=")[1] ?? "", 10);
    if (!isNaN(v) && v > 0 && v <= 65535) return v;
  }
  const env = process.env["MCP_PORT"];
  if (env) {
    const v = parseInt(env, 10);
    if (!isNaN(v) && v > 0 && v <= 65535) return v;
  }
  return 8060;
};

const getLocale = (): SupportedLocale | undefined => {
  const arg = process.argv.find((a) => a.startsWith("--lang="));
  if (arg) {
    const lang = arg.split("=")[1];
    if (lang === "ja" || lang === "en") return lang;
  }
  return undefined;
};

const getToken = (): string => {
  const token = process.env["MCP_BRIDGE_TOKEN"];
  if (!token || token.trim().length === 0) {
    console.error(
      "FATAL: MCP_BRIDGE_TOKEN is not set. Authentication is mandatory for " +
        "the Streamable HTTP MCP transport. Set MCP_BRIDGE_TOKEN to a strong " +
        "secret (see .env.example) and restart."
    );
    process.exit(1);
  }
  return token;
};

const splitEnvList = (name: string): string[] | undefined => {
  const raw = process.env[name];
  if (!raw) return undefined;
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.length > 0 ? parts : undefined;
};

// Only run the server when executed directly (`bun src/server-pack.ts` or the
// built `dist/server-pack.js`). Importing this module (e.g. from the
// integration-test harness) must not bind ports or install signal handlers.
if (import.meta.main) {
  if (process.argv.includes("--auto-test")) {
    // The integration sweep runs the full stack against an in-memory world.
    // It lives in tests/ (kept out of the dist build), so route there.
    console.error(
      "The --auto-test sweep moved to `bun run test:auto` " +
        "(tests/auto-test.ts). It boots this server + a fake pack and " +
        "exercises every tool end-to-end."
    );
    process.exit(2);
  }

  const server = new MinecraftPackMCPServer();

  void server.start(
    getPort(),
    getMcpPort(),
    getToken(),
    getLocale(),
    splitEnvList("MCP_ALLOWED_HOSTS"),
    splitEnvList("MCP_ALLOWED_ORIGINS")
  );

  process.on("unhandledRejection", (reason) => {
    console.error("[unhandledRejection]", reason);
  });
  process.on("uncaughtException", (err) => {
    console.error("[uncaughtException]", err);
  });
  process.on("SIGINT", () => void server.shutdown("SIGINT"));
  process.on("SIGTERM", () => void server.shutdown("SIGTERM"));
}
