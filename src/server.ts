// Side-effect import: patches a socket-be disconnect crash. Must come before
// socket-be is instantiated. See src/utils/socket-be-fixes.ts.
import "./utils/socket-be-fixes.js";
import {
  Server as SocketBE,
  ServerEvent,
  World,
  Agent,
  PlayerJoinSignal,
  PlayerLeaveSignal,
  WorldAddSignal,
  WorldRemoveSignal,
  RequestTimeoutError,
  CommandResult,
} from "socket-be";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ConnectedPlayer, ToolCallResult } from "./types.js";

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

// Socket-BE Core API tools (recommended)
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

import { BaseTool } from "./tools/base/tool.js";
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
import { removeTrackedTickingAreas } from "./utils/integration/ensure-loaded.js";

/** Narrows a ToolCallData payload to a plain string-keyed record, or null. */
function asDataRecord(
  data: ToolCallResult["data"]
): Record<string, unknown> | null {
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return null;
}

/**
 * Reads a numeric field from an unknown record, returning undefined when
 * the value is missing or not a number.
 */
function readNumber(
  record: Record<string, unknown> | null,
  key: string
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" ? value : undefined;
}

/**
 * MCP server for Minecraft Bedrock Edition
 *
 * Controls Minecraft Bedrock Edition through a WebSocket connection and
 * implements the MCP (Model Context Protocol) protocol to provide
 * integration with AI clients (such as Claude Desktop).
 *
 * @description
 * This server provides the following features:
 * - Minecraft Bedrock Edition connection via WebSocket
 * - AI client integration compliant with the MCP 2.0 protocol
 * - 15 types of layered tools (basic operations and composite operations)
 * - Player, agent, world, and building control
 *
 * @example
 * ```typescript
 * // Start the server
 * const server = new MinecraftMCPServer();
 * server.start(8001);
 *
 * // Connect from Minecraft: /connect localhost:8001/ws
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 * @see {@link https://github.com/Mming-Lab/minecraft-bedrock-mcp-server}
 * @see {@link https://modelcontextprotocol.io/} MCP Protocol
 */
export class MinecraftMCPServer {
  private connectedPlayer: ConnectedPlayer | null = null;
  private socketBE: SocketBE | null = null;
  private tools: BaseTool[] = [];
  private currentWorld: World | null = null;
  private currentAgent: Agent | null = null;
  private mcpServer: McpServer;
  /** Port the Minecraft WebSocket server listens on (used in user-facing hints). */
  private port = 8001;
  /** Guards the shutdown path from running twice on repeated signals. */
  private shuttingDown = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatInFlight = false;
  private heartbeatFailures = 0;

  constructor() {
    // Initialize the official MCP SDK server
    this.mcpServer = new McpServer(
      {
        name: "minecraft-bedrock-education-mcp",
        version: "1.0.0",
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );
  }

  /**
   * Starts the MCP server
   *
   * Initializes the WebSocket server and the MCP interface, then waits
   * for a connection from a Minecraft client.
   *
   * @param port - WebSocket server port number (default: 8001)
   * @throws If the WebSocket server fails to start
   *
   * @example
   * ```typescript
   * const server = new MinecraftMCPServer();
   * server.start(8001); // Start on port 8001
   *
   * // Connect from Minecraft:
   * // /connect localhost:8001/ws
   * ```
   */
  public async start(
    port: number = 8001,
    locale?: SupportedLocale
  ): Promise<void> {
    // Initialize the language settings
    initializeLocale(locale);

    // Initialize MCP and the tools
    await this.setupMCPServer();

    // Start the Socket-BE server
    this.setupSocketBEServer(port);

    // Register event handlers
    this.setupEventHandlers();
  }

  /**
   * Initializes the MCP server and the tools
   * @private
   */
  private async setupMCPServer(): Promise<void> {
    // Initialize the tools
    this.initializeTools();

    // Register the basic tools
    this.registerBasicTools();

    // Register the modular tools
    this.registerModularTools();

    // Connect to the MCP Stdio Transport
    const transport = new StdioServerTransport();
    await this.mcpServer.connect(transport);
  }

  /**
   * Starts the Socket-BE server
   * @private
   */
  private setupSocketBEServer(port: number): void {
    this.port = port;
    // Start the Socket-BE Minecraft server. packetTimeout is set explicitly
    // (socket-be defaults to 10s) so a non-responsive Minecraft client makes
    // runCommand reject with RequestTimeoutError instead of an MCP tool call
    // appearing to stall. 15s allows headroom for heavy fills during chunk gen.
    this.socketBE = new SocketBE({ port, packetTimeout: 15000 });

    // Log to stderr only when not in MCP mode
    if (process.stdin.isTTY !== false) {
      console.error(
        `Starting SocketBE Minecraft WebSocket server on port: ${port}`
      );
      console.error(`Connect from Minecraft: /connect localhost:${port}/ws`);
    }
  }

  /**
   * Registers the Socket-BE event handlers
   * @private
   */
  private setupEventHandlers(): void {
    if (!this.socketBE) return;

    this.socketBE.on(ServerEvent.Open, () => {
      this.handleServerOpen();
    });

    // A (re)connecting Minecraft client surfaces as WorldAdd. Attaching here
    // makes reconnects near-instant instead of waiting up to 30s for the
    // periodic world check.
    this.socketBE.on(ServerEvent.WorldAdd, async (ev: WorldAddSignal) => {
      try {
        await this.initializeWorld(ev.world);
        await this.sendWorldMessage(
          "§a[MCP Server] Connected! AI tools are now available."
        );
      } catch {
        // Keep the server alive; the periodic check is a fallback.
      }
    });

    // WorldRemove fires on socket close even when Minecraft never sent a clean
    // player-leave (network drop, game crash). This is the authoritative
    // disconnect signal and prevents a stale currentWorld reference.
    this.socketBE.on(ServerEvent.WorldRemove, (ev: WorldRemoveSignal) => {
      this.teardownConnection(`world removed (code ${ev.code})`);
    });

    this.socketBE.on(ServerEvent.Close, () => {
      this.teardownConnection("server closed");
    });

    this.socketBE.on(ServerEvent.PlayerJoin, async (ev: PlayerJoinSignal) => {
      await this.handlePlayerJoin(ev);
    });

    this.socketBE.on(ServerEvent.PlayerLeave, (ev: PlayerLeaveSignal) => {
      this.handlePlayerLeave(ev);
    });
  }

  /**
   * Handles the server Open event
   * @private
   */
  private handleServerOpen(): void {
    if (process.stdin.isTTY !== false) {
      console.error("SocketBE server has started");
    }

    // Forcibly set the world and agent after 10 seconds
    this.scheduleWorldInitialization(10000);

    // Periodic world check (every 30 seconds)
    this.startPeriodicWorldCheck(30000);

    // Detect dead sockets (network drop with no close frame): socket-be has no
    // WS ping/pong, so probe liveness ourselves and tear down on timeout.
    // 5s interval keeps Minecraft's WebSocket alive and detects drops quickly.
    this.startConnectionHeartbeat(5000);
  }

  /**
   * Periodically probes the live connection with a cheap, side-effect-free
   * command. A RequestTimeoutError means the socket is dead even though no
   * close event fired, so we run the normal disconnect teardown.
   * @private
   */
  private startConnectionHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(async () => {
      if (!this.currentWorld || this.heartbeatInFlight || this.shuttingDown) {
        return;
      }
      this.heartbeatInFlight = true;
      const world = this.currentWorld;
      try {
        await world.runCommand("time query gametime", { timeout: 8000 });
        this.heartbeatFailures = 0;
      } catch (error) {
        if (this.currentWorld === world && this.isConnectionLost(error)) {
          this.heartbeatFailures++;
          // Require 2 consecutive failures before tearing down — a single
          // transient latency spike on high-ping networks won't kill the session.
          if (this.heartbeatFailures >= 2) {
            this.heartbeatFailures = 0;
            this.teardownConnection("heartbeat timeout (socket unresponsive)");
          }
        }
      } finally {
        this.heartbeatInFlight = false;
      }
    }, intervalMs);
  }

  /**
   * True when an error indicates the Minecraft connection is gone (timed out
   * or closed mid-request), as opposed to a normal command failure.
   * @private
   */
  private isConnectionLost(error: unknown): boolean {
    if (error instanceof RequestTimeoutError) return true;
    const msg = (
      error instanceof Error ? error.message : String(error)
    ).toLowerCase();
    return (
      msg.includes("connection closed") ||
      msg.includes("aborted") ||
      msg.includes("invalidconnection")
    );
  }

  /**
   * Clears all connection-derived state and detaches it from every tool.
   * Idempotent: safe to call from PlayerLeave, WorldRemove, Close, and the
   * heartbeat without double-handling.
   * @private
   */
  private teardownConnection(reason: string): void {
    if (!this.currentWorld && !this.connectedPlayer) return;

    if (process.stdin.isTTY !== false) {
      console.error(`Minecraft connection lost: ${reason}`);
    }

    this.connectedPlayer = null;
    this.currentWorld = null;
    this.currentAgent = null;
    this.heartbeatFailures = 0;

    this.tools.forEach((tool) => {
      tool.setSocketBEInstances(null, null);
    });
  }

  /**
   * User-facing message returned by tools when nothing is connected, with the
   * exact command needed to (re)connect.
   * @private
   */
  private disconnectedMessage(): string {
    return `Minecraft is not connected. In Minecraft, run: /connect localhost:${this.port}/ws`;
  }

  /**
   * Schedules world initialization
   * @private
   */
  private scheduleWorldInitialization(delayMs: number): void {
    setTimeout(async () => {
      try {
        const worlds = this.socketBE?.worlds;
        if (worlds && worlds instanceof Map && worlds.size > 0) {
          const firstWorld = Array.from(worlds.values())[0];
          if (firstWorld) {
            await this.initializeWorld(firstWorld);
            await this.sendWorldMessage(
              "§a[MCP Server] Connected! AI tools are now available."
            );
          }
        }
      } catch {
        // Ignore forced-setup failures and keep the server running
      }
    }, delayMs);
  }

  /**
   * Starts the periodic world check
   * @private
   */
  private startPeriodicWorldCheck(intervalMs: number): void {
    setInterval(async () => {
      if (!this.currentWorld && this.socketBE) {
        const worlds = this.socketBE.worlds;
        if (worlds instanceof Map && worlds.size > 0) {
          const firstWorld = Array.from(worlds.values())[0];
          if (firstWorld) {
            await this.initializeWorld(firstWorld);
            await this.sendWorldMessage(
              "§a[MCP Server] Delayed connection complete! AI tools are now available."
            );
          }
        }
      }
    }, intervalMs);
  }

  /**
   * Initializes the world and agent, then applies them to the tools
   * @private
   */
  private async initializeWorld(world: World): Promise<void> {
    this.currentWorld = world;

    // Get the agent
    try {
      this.currentAgent = await this.currentWorld.getOrCreateAgent();
    } catch {
      // The server continues even if getting the agent fails
      this.currentAgent = null;
    }

    // Set placeholder player information
    if (!this.connectedPlayer) {
      this.connectedPlayer = {
        ws: null,
        name: "MinecraftPlayer",
        id: randomUUID(),
      };
    }

    // Apply the Socket-BE instances to all tools
    this.updateToolsWithWorldInstances();
  }

  /**
   * Applies the world and agent to all tools
   * @private
   */
  private updateToolsWithWorldInstances(): void {
    this.tools.forEach((tool) => {
      tool.setSocketBEInstances(this.currentWorld, this.currentAgent);
    });
  }

  /**
   * Sends a message to the world (ignores errors)
   * @private
   */
  private async sendWorldMessage(message: string): Promise<void> {
    try {
      await this.currentWorld?.sendMessage(message);
    } catch {
      // Ignore message-send failures
    }
  }

  /**
   * Handles a player join
   * @private
   */
  private async handlePlayerJoin(ev: PlayerJoinSignal): Promise<void> {
    if (process.stdin.isTTY !== false) {
      console.error("A new player has joined:", ev.player.name);
    }

    // Send a join-confirmation message to Minecraft
    await this.sendWorldMessage(
      `§b[MCP Server] §fWelcome, ${ev.player.name}! The AI assistant is available.`
    );

    this.connectedPlayer = {
      ws: null, // Direct ws access is not needed with SocketBE
      name: ev.player.name || "unknown",
      id: randomUUID(),
    };

    this.currentWorld = ev.world;

    // Get the agent
    try {
      if (this.currentWorld) {
        this.currentAgent = await this.currentWorld.getOrCreateAgent();
      }
    } catch (error) {
      console.error("Failed to get or create agent:", error);
      this.currentAgent = null;
    }

    // Update the Socket-BE instances on all tools
    this.updateToolsWithWorldInstances();
  }

  /**
   * Handles a player leave
   * @private
   */
  private handlePlayerLeave(ev: PlayerLeaveSignal): void {
    this.teardownConnection(`player left (${ev.player.name})`);
  }

  /**
   * Initializes the available tools
   *
   * Registers the Level 1 (basic operations) and Level 2 (composite
   * operations) tools and injects the command execution function into
   * each tool.
   *
   * @internal
   */
  private initializeTools(): void {
    this.tools = [
      // Socket-BE Core API tools (recommended - simple and AI-friendly)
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

      // Advanced Building tools (high-level building features)
      new BuildCubeTool(), // ✅ Fully working
      new BuildLineTool(), // ✅ Fully working
      new BuildSphereTool(), // ✅ Fully working
      new BuildCylinderTool(), // ✅ Fixed
      new BuildParaboloidTool(), // ✅ Basic operation
      new BuildHyperboloidTool(), // ✅ Basic operation
      new BuildRotateTool(), // ✅ Basic operation
      new BuildTransformTool(), // ✅ Basic operation
      new BuildTorusTool(), // ✅ Fix complete
      new BuildHelixTool(), // ✅ Fix complete
      new BuildEllipsoidTool(), // ✅ Fix complete
      new BuildBezierTool(), // ✅ Newly added (variable control point Bezier curve)
    ];

    // Set the command execution function and Socket-BE instances on all tools
    const commandExecutor = async (
      command: string
    ): Promise<ToolCallResult> => {
      return this.executeCommand(command);
    };

    this.tools.forEach((tool) => {
      tool.setCommandExecutor(commandExecutor);
      tool.setSocketBEInstances(this.currentWorld, this.currentAgent);
    });

    // Set the tool registry on the SequenceTool
    const sequenceTool = this.tools.find(
      (tool) => tool.name === "sequence"
    ) as SequenceTool;
    if (sequenceTool) {
      const toolRegistry = new Map<string, BaseTool>();
      this.tools.forEach((tool) => {
        toolRegistry.set(tool.name, tool);
      });
      sequenceTool.setToolRegistry(toolRegistry);
    }
  }

  /**
   * Wraps text in the MCP tool-response envelope.
   * @private
   */
  private mcpText(text: string): {
    content: { type: "text"; text: string }[];
  } {
    return { content: [{ type: "text", text }] };
  }

  /**
   * Registers the basic tools with the MCP SDK
   */
  private registerBasicTools(): void {
    // send_message tool
    this.mcpServer.registerTool(
      "send_message",
      {
        title: "Send Message",
        description:
          "Send a chat message to the connected Minecraft player. ALWAYS provide a message parameter. Use this to communicate with the player about build progress or instructions.",
        inputSchema: {
          message: z
            .string()
            .describe(
              "The text message to send to the player (REQUIRED - never call this without a message)"
            ),
        },
      },
      async ({ message }: { message: string }) => {
        const result = await this.sendMessage(
          message || "Hello from MCP server!"
        );

        let responseText: string;
        if (result.success) {
          responseText = result.message || "Message sent successfully";
        } else {
          // Append hints to the error message
          const errorMsg = result.message || "Failed to send message";
          responseText = `❌ ${enrichErrorWithHints(errorMsg)}`;
        }

        return this.mcpText(responseText);
      }
    );

    // execute_command tool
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

        // Token optimization: summarize the command result.
        // Narrow the heterogeneous data payload to the fields the
        // optimizer actually reads.
        const dataRecord = asDataRecord(result.data);
        const error = dataRecord?.["error"];
        const statusMessage = dataRecord?.["statusMessage"];
        const command2 = dataRecord?.["command"];
        const statusCode = readNumber(dataRecord, "statusCode");
        const successCount = readNumber(dataRecord, "successCount");
        const commandResultLike = {
          ...(statusCode !== undefined ? { statusCode } : {}),
          ...(successCount !== undefined ? { successCount } : {}),
          ...(typeof error === "string" ? { error } : {}),
          ...(typeof statusMessage === "string" ? { statusMessage } : {}),
          ...(typeof command2 === "string" ? { command: command2 } : {}),
        };
        const optimized = optimizeCommandResult(commandResultLike);

        let responseText: string;
        if (result.success) {
          responseText = `✅ ${optimized.summary}`;
          if (optimized.details) {
            responseText += `\n\n${JSON.stringify(optimized.details, null, 2)}`;
          }
        } else {
          // Append hints to the error message
          const errorMsg = result.message || "Command execution failed";
          const enrichedError = enrichErrorWithHints(errorMsg);
          responseText = `❌ ${enrichedError}`;
        }

        // Response size check
        const sizeWarning = checkResponseSize(responseText);
        if (sizeWarning) {
          responseText += `\n\n${sizeWarning}`;
        }

        return this.mcpText(responseText);
      }
    );
  }

  /**
   * Registers the modular tools with the MCP SDK
   */
  private registerModularTools(): void {
    const schemaConverter = new SchemaToZodConverter();

    this.tools.forEach((tool) => {
      // Convert inputSchema to Zod format (using SchemaToZodConverter)
      const zodSchema = schemaConverter.convert(tool.inputSchema);

      // Register the tool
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

            let responseText: string;

            if (result.success) {
              // Optimize for building tools
              if (tool.name.startsWith("build_")) {
                // Narrow the heterogeneous data payload to the build
                // fields the optimizer reads.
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
                responseText = `✅ ${optimized.message}`;
                if (optimized.summary) {
                  responseText += `\n\n📊 Summary:\n${JSON.stringify(optimized.summary, null, 2)}`;
                }
              } else {
                // For regular tools
                responseText =
                  result.message || `Tool ${tool.name} executed successfully`;
                if (result.data) {
                  // Data size check
                  const dataStr = JSON.stringify(result.data, null, 2);
                  const sizeWarning = checkResponseSize(dataStr);

                  if (sizeWarning) {
                    // If too large, show only the data type
                    responseText += `\n\n${sizeWarning}`;
                    responseText += `\nData type: ${Array.isArray(result.data) ? `Array[${result.data.length}]` : typeof result.data}`;
                  } else {
                    responseText += `\n\nData: ${dataStr}`;
                  }
                }
              }
            } else {
              // Append hints to the error message
              const errorMsg = result.message || "Tool execution failed";
              const enrichedError = enrichErrorWithHints(errorMsg);
              responseText = `❌ ${enrichedError}`;
              if (result.data) {
                responseText += `\n\nDetails:\n${JSON.stringify(result.data, null, 2)}`;
              }
            }

            return this.mcpText(responseText);
          } catch (error) {
            const errorMsg =
              error instanceof Error ? error.message : String(error);
            const errorStack = error instanceof Error ? error.stack : undefined;

            const exceptionMessage = `Tool execution failed with exception: ${errorMsg}${errorStack ? `\n\nStack trace:\n${errorStack}` : ""}`;

            return this.mcpText(`❌ ${exceptionMessage}`);
          }
        }
      );
    });
  }

  private lastCommandResponse: CommandResult<Record<string, unknown>> | null =
    null;

  /**
   * Sends a message to the connected Minecraft player
   *
   * @param text - The message text to send
   * @returns The send result
   *
   * @example
   * ```typescript
   * const result = server.sendMessage("Hello, Minecraft!");
   * if (result.success) {
   *   console.log("Message sent successfully");
   * }
   * ```
   */
  public async sendMessage(text: string): Promise<ToolCallResult> {
    if (!this.currentWorld) {
      if (process.stdin.isTTY !== false) {
        console.error("Error: no player is connected");
      }
      return { success: false, message: this.disconnectedMessage() };
    }

    try {
      if (process.stdin.isTTY !== false) {
        console.error(`Sending message: ${text}`);
      }

      await this.currentWorld.sendMessage(text);
      return { success: true, message: "Message sent successfully" };
    } catch (error) {
      if (process.stdin.isTTY !== false) {
        console.error("Message send error:", error);
      }
      return { success: false, message: `Failed to send message: ${error}` };
    }
  }

  /**
   * Executes a Minecraft command
   *
   * @param command - The Minecraft command to execute (without the "/" prefix)
   * @returns The command execution result
   *
   * @example
   * ```typescript
   * // Teleport the player
   * server.executeCommand("tp @p 100 64 200");
   *
   * // Place a block
   * server.executeCommand("setblock 0 64 0 minecraft:stone");
   * ```
   */
  public async executeCommand(command: string): Promise<ToolCallResult> {
    if (!this.currentWorld) {
      return { success: false, message: this.disconnectedMessage() };
    }

    try {
      const result = await this.currentWorld.runCommand(command);

      // Store the response in lastCommandResponse (used for retrieving position info, etc.)
      this.lastCommandResponse = result;

      // Surface the real Bedrock command status instead of always claiming
      // success. socket-be returns { statusCode, statusMessage }; a negative
      // statusCode means the command failed (this mirrors socket-be's own
      // setBlock/fillBlocks behavior, which throws when statusCode < 0).
      // The statusMessage carries the human-readable outcome the caller needs
      // (e.g. "961 blocks filled", "No targets matched selector").
      const statusCode = result?.statusCode;
      const statusMessage = result?.statusMessage;
      const failed = typeof statusCode === "number" && statusCode < 0;

      return {
        success: !failed,
        message: failed
          ? `Command failed (status ${statusCode}): ${
              statusMessage || "unknown error"
            }`
          : statusMessage || "Command executed successfully",
        data: result,
      };
    } catch (error) {
      if (this.isConnectionLost(error)) {
        return {
          success: false,
          message:
            error instanceof RequestTimeoutError
              ? `Minecraft did not respond within the timeout. It may be lagging, paused, or the world was closed. ${this.disconnectedMessage()}`
              : `Minecraft disconnected mid-command. ${this.disconnectedMessage()}`,
        };
      }
      return {
        success: false,
        message: `Command execution failed: ${error}`,
      };
    }
  }

  /**
   * Retrieves the most recent command response (position info, etc.)
   */
  public getLastCommandResponse(): CommandResult<
    Record<string, unknown>
  > | null {
    return this.lastCommandResponse;
  }

  /**
   * Graceful shutdown: remove ticking areas this process created, then close
   * the WebSocket server (socket-be sends `closewebsocket` and stops the wss).
   * The whole sequence is bounded so a wedged socket can never block exit.
   */
  public async shutdown(signal: string): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (process.stdin.isTTY !== false) {
      console.error(`Received ${signal}, shutting down gracefully...`);
    }

    const cleanup = (async () => {
      if (this.currentWorld) {
        try {
          await removeTrackedTickingAreas(this.currentWorld);
        } catch {
          // Best-effort: do not let world cleanup block server shutdown.
        }
      }
      try {
        await this.socketBE?.stop();
      } catch {
        // Best-effort: closing the WS server should not throw on the way out.
      }
    })();

    // Hard cap so an unresponsive Minecraft client cannot hang the process.
    await Promise.race([
      cleanup,
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);

    process.exit(0);
  }
}

// Start the server
const server = new MinecraftMCPServer();

// Get the port number from the command-line arguments
const getPort = (): number => {
  // Get from the command-line arguments (--port=8002)
  const portArg = process.argv.find((arg) => arg.startsWith("--port="));
  if (portArg) {
    const portValue = portArg.split("=")[1];
    if (portValue !== undefined) {
      const port = parseInt(portValue);
      if (!isNaN(port) && port > 0 && port <= 65535) {
        return port;
      }
    }
  }

  // Default value
  return 8001;
};

// Get the language setting from the command-line arguments
const getLocale = (): SupportedLocale | undefined => {
  // Get from the command-line arguments (--lang=ja or --lang=en)
  const langArg = process.argv.find((arg) => arg.startsWith("--lang="));
  if (langArg) {
    const lang = langArg.split("=")[1];
    if (lang === "ja" || lang === "en") {
      return lang;
    }
  }

  // Default is auto-detection (undefined)
  return undefined;
};

const port = getPort();
const locale = getLocale();
server.start(port, locale);

process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", err);
});

process.on("SIGINT", () => {
  void server.shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void server.shutdown("SIGTERM");
});
