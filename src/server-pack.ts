import { failureDetails } from "./transport/pack-errors.js";
import { removeTrackedTickingAreas } from "./utils/integration/ensure-loaded.js";
import { GoalService } from "./controller/goals.js";
import { AgentGoalTool } from "./tools/core/agent-goal.js";
import { JobService } from "./jobs/service.js";
import { JobsTool } from "./tools/core/jobs.js";
import { httpLifecycleFromEnv } from "./transport/mcp-http-config.js";
import { AgentService } from "./agent/service.js";
import { ObserveTool } from "./tools/core/observe.js";
import { AgentTool } from "./tools/core/agent.js";
import { agentContext, type AgentContext } from "./agent/context.js";
/**
 * server-pack.ts — MCP server using the behavior-pack transport.
 *
 * The bridge is a long-lived service exposing Streamable HTTP MCP. A Bedrock behavior pack still connects automatically via HTTP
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

import {
  McpServer,
  ResourceTemplate,
  ResourceNotFoundError,
} from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";

import { PackBridge, PackTaskError } from "./transport/pack-bridge.js";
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

import { BaseTool } from "./tools/base/tool.js";
import {
  initializeLocale,
  SupportedLocale,
} from "./utils/i18n/locale-manager.js";
import { SequenceBudget } from "./resources/sequence-budget.js";
import { ToolResults, toolResultSchema } from "./resources/tool-results.js";
import { toolAnnotations } from "./tools/metadata.js";
import { ToolPerformance } from "./transport/tool-performance.js";
import { agentGoalHelp } from "./controller/goal-help.js";
import { ToolSchemaCache } from "./utils/tool-schema-cache.js";
import { enrichErrorWithHints } from "./utils/error-hints.js";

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
  private readonly toolSchemas = new ToolSchemaCache();
  private readonly sequenceBudget = new SequenceBudget();
  private readonly resultArtifacts = new ToolResults();
  private readonly toolPerformance = new ToolPerformance();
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
      [...this.tools, ...this.gameplayTools].forEach((t) => t.setWorld(null));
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
    const world = this.bridge.world;
    [...this.tools, ...this.gameplayTools].forEach((t) => t.setWorld(world));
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
      t.setWorld(null); // will be set when pack connects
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

  private resultOwner(context: AgentContext): string {
    return JSON.stringify([
      context.access?.role ?? "admin",
      context.access?.principal ?? "admin",
    ]);
  }

  private registerResources(mcp: McpServer, context: AgentContext): void {
    mcp.registerResource(
      "operation-receipt",
      new ResourceTemplate("minecraft://operations/{id}", { list: undefined }),
      {
        title: "Operation reconciliation receipt",
        mimeType: "application/json",
        description:
          "Read the receipt URI in an uncertain-operation error before considering another mutation. Scoped to its authenticated caller, retained up to five minutes in bridge memory; completed means a native response arrived, so inspect result.statusCode. Missing/expired never proves nonexecution.",
      },
      (uri, variables) => {
        const id = variables["id"];
        const receipt =
          typeof id === "string"
            ? this.bridge.operationReceipts.read(id, this.resultOwner(context))
            : undefined;
        if (!receipt)
          throw new ResourceNotFoundError(
            "Operation receipt unavailable or expired; do not infer nonexecution"
          );
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(receipt),
            },
          ],
        };
      }
    );
    mcp.registerResource(
      "agent-goal-help",
      "minecraft://help/agent-goal",
      {
        title: "Physical goal policies and constraints",
        mimeType: "text/plain",
      },
      (uri) => ({
        contents: [
          { uri: uri.href, mimeType: "text/plain", text: agentGoalHelp },
        ],
      })
    );
    mcp.registerResource(
      "tool-result",
      new ResourceTemplate("minecraft://results/{id}/{part}", {
        list: undefined,
      }),
      {
        title: "Retained exact tool results",
        mimeType: "application/json",
        description:
          "Authenticated, expiring exact JSON pages and images. Read the URI returned in result.delivery.uri; follow its index and page next links. Retention lasts up to five minutes and may evict older results.",
      },
      (_uri, variables) => {
        const id = variables["id"],
          part = variables["part"];
        if (typeof id !== "string" || typeof part !== "string")
          throw new Error("Invalid result resource");
        return {
          contents: [
            this.resultArtifacts.read(this.resultOwner(context), id, part),
          ],
        };
      }
    );
    if (context.access?.role !== "agent") {
      mcp.registerResource(
        "block-metadata",
        new ResourceTemplate("minecraft://blocks/{block}", { list: undefined }),
        {
          title: "Runtime block states",
          mimeType: "application/json",
          description:
            "A runtime block ID's default states and valid values. Use namespace:block IDs; lists come from minecraft://block-catalog/_/0.",
        },
        async (uri, variables, requestContext) => {
          const block = variables["block"];
          if (
            typeof block !== "string" ||
            !/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(block) ||
            block.length > 128
          )
            throw new Error("Invalid block ID");
          const result = await agentContext.run(
            { ...context, signal: requestContext.mcpReq.signal },
            () => this.bridge.blockQueryOp({ op: "describe", blockType: block })
          );
          if (result.statusCode < 0) throw new Error(result.statusMessage);
          return {
            contents: [
              {
                uri: uri.href,
                mimeType: "application/json",
                text: JSON.stringify(result.data),
              },
            ],
          };
        }
      );
      mcp.registerResource(
        "block-catalog",
        new ResourceTemplate("minecraft://block-catalog/{prefix}/{offset}", {
          list: undefined,
        }),
        {
          title: "Runtime block ID search",
          mimeType: "application/json",
          description:
            "Search IDs by substring, 64 per page. Use _ for all IDs and offset 0 initially; follow nextOffset.",
        },
        async (uri, variables, requestContext) => {
          const prefix = variables["prefix"],
            rawOffset = variables["offset"];
          if (
            typeof prefix !== "string" ||
            !/^[a-z0-9_:.-]{1,128}$/.test(prefix) ||
            typeof rawOffset !== "string" ||
            !/^(0|[1-9]\d*)$/.test(rawOffset) ||
            !Number.isSafeInteger(Number(rawOffset))
          )
            throw new Error("Invalid catalog prefix or offset");
          const result = await agentContext.run(
            { ...context, signal: requestContext.mcpReq.signal },
            () =>
              this.bridge.blockQueryOp({
                op: "catalog",
                prefix: prefix === "_" ? "" : prefix,
                offset: Number(rawOffset),
              })
          );
          if (result.statusCode < 0) throw new Error(result.statusMessage);
          return {
            contents: [
              {
                uri: uri.href,
                mimeType: "application/json",
                text: JSON.stringify(result.data),
              },
            ],
          };
        }
      );
    }
    if (context.access?.role !== "agent")
      mcp.registerResource(
        "tool-performance",
        "minecraft://diagnostics/tools",
        {
          title: "Tool execution measurements",
          mimeType: "application/json",
          description:
            "Bounded per-action handler counts, errors, response bytes and recent latency. Excludes SDK input rejections and contains no arguments or player identities.",
        },
        (uri) => ({
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(this.toolPerformance.snapshot()),
            },
          ],
        })
      );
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
    this.registerResources(mcp, context);
  }

  private registerModularTools(mcp: McpServer, context: AgentContext): void {
    const registered =
      context.access?.role === "agent" ? this.gameplayTools : this.tools;
    registered.forEach((tool) => {
      mcp.registerTool(
        tool.name,
        {
          title: tool.name,
          description: tool.description,
          inputSchema: this.toolSchemas.get(tool),
          outputSchema: toolResultSchema,
          annotations: toolAnnotations(tool.name),
        },
        async (args: Record<string, unknown>, requestContext) => {
          const owner = this.resultOwner(context);
          return this.sequenceBudget.run(
            owner,
            async (reserveSequenceBytes) => {
              const started = performance.now();
              let result: ToolCallResult;
              try {
                const worldSignal = this.bridge.connectionSignal;
                const signal = this.bridge.isConnected
                  ? AbortSignal.any([worldSignal, requestContext.mcpReq.signal])
                  : requestContext.mcpReq.signal;
                result = await agentContext.run(
                  { ...context, signal, worldSignal, reserveSequenceBytes },
                  () => BaseTool.runValidated(tool, args)
                );
                if (!result.success)
                  result = {
                    ...result,
                    message: enrichErrorWithHints(
                      result.message ?? "Tool execution failed"
                    ),
                  };
              } catch (error) {
                const msg =
                  error instanceof Error ? error.message : String(error);
                result = {
                  success: false,
                  message: `Tool execution exception: ${msg}`,
                  code: "TOOL_EXCEPTION",
                  ...failureDetails(error),
                };
              }
              const response: CallToolResult = this.resultArtifacts.format(
                owner,
                result
              );
              this.toolPerformance.record(
                tool.name,
                args["action"] ?? args["op"],
                performance.now() - started,
                Buffer.byteLength(JSON.stringify(response)),
                !result.success
              );
              return response;
            }
          );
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
      if (err instanceof PackTaskError)
        return {
          success: false,
          message: err.message,
          code: err.code,
          outcome: err.outcome,
          retryable: err.retryable,
          data: { command },
        };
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
   * in-process test harness.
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
    for (const tool of this.tools)
      if (tool instanceof CameraTool || tool instanceof ScanTool)
        tool.dispose();
    this.resultArtifacts.clear();
    await this.goals.stop();
    await this.agents.stop();
    await removeTrackedTickingAreas(this.bridge.world);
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
