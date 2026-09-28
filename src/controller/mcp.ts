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
    const body = r.structuredContent as
      | { success?: boolean; data?: T }
      | undefined;
    if (
      name === "agent" &&
      (body?.data as AgentSnapshot | undefined)?.action?.state === "failed"
    )
      return body!.data!;
    if (r.isError || !body?.success || !body.data)
      throw new Error("MCP_OPERATION_FAILED");
    return body.data;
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
