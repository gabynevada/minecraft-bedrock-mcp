import { sdkEnvelope } from "../client/mcp-result.js";
import { MinecraftClient } from "../client/minecraft-client.js";
import type {
  AgentInput,
  AgentObservation,
  AgentSnapshot,
} from "../agent/protocol.js";
import type { ControlTransport } from "./controller.js";
/** Dedicated connection: one controller owns one character, using restricted credentials. */
export class McpCharacterTransport implements ControlTransport {
  private readonly client: MinecraftClient;
  constructor(
    private readonly options: { url: string; token: string; agent: string }
  ) {
    if (new URL(options.url).pathname !== "/mcp/agent")
      throw new Error("RESTRICTED_ENDPOINT_REQUIRED");
    this.client = new MinecraftClient(options);
  }
  async connect() {
    await this.client.connect();
    try {
      const state = await this.act({ action: "join", wait_ms: 1000 });
      if (state.action?.state !== "completed")
        throw new Error("CONTROL_NOT_ACQUIRED");
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  async close() {
    try {
      await this.client.sdk.callTool(
        { name: "agent", arguments: { action: "release" } },
        { timeout: 2000 }
      );
    } finally {
      await this.client.sdk.close();
    }
  }
  private async call<T>(
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    const r = await this.client.sdk.callTool(
      { name, arguments: input },
      { timeout: 5000, ...(signal ? { signal } : {}) }
    );
    const body = await sdkEnvelope(this.client.sdk, r, name, signal);
    const data = body.data as
      | Partial<AgentObservation & AgentSnapshot>
      | undefined;
    if (
      !data ||
      typeof data.generation !== "string" ||
      (name === "observe" && (!data.self || !Number.isFinite(data.tick)))
    )
      throw new Error(body.message ?? "MCP_OPERATION_FAILED");
    if (name === "agent" && data.action?.state === "failed") return data as T;
    if (r.isError || !body.success)
      throw new Error(body.message ?? "MCP_OPERATION_FAILED");
    return data as T;
  }
  observe(signal?: AbortSignal) {
    return this.call<AgentObservation>(
      "observe",
      { agent: this.options.agent, image: false },
      signal
    );
  }
  act(input: AgentInput, signal?: AbortSignal) {
    return this.call<AgentSnapshot>(
      "agent",
      { ...input, agent: this.options.agent },
      signal
    );
  }
}
