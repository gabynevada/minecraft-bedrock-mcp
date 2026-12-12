import { PROJECT_VERSION } from "../version.js";
import { JobsClient } from "./jobs.js";
import { randomUUID } from "node:crypto";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

/** Stateless MCP client. Controller IDs are application selectors scoped to credentials. */
export class MinecraftClient {
  readonly sdk = new Client(
    { name: "minecraft-bedrock-client", version: PROJECT_VERSION },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
    }
  );
  readonly jobs = new JobsClient(this.sdk);
  readonly controllerId: string;
  constructor(
    private readonly options: {
      url: string;
      token: string;
      controllerId?: string;
      profileId?: string;
    }
  ) {
    this.controllerId = options.controllerId ?? randomUUID();
  }
  async connect(): Promise<void> {
    await this.sdk.connect(
      new StreamableHTTPClientTransport(new URL(this.options.url), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${this.options.token}`,
            "X-MCP-Controller-Id": this.controllerId,
            ...(this.options.profileId
              ? { "X-MCP-Agent-Id": this.options.profileId }
              : {}),
          },
        },
      })
    );
  }
  async close(): Promise<void> {
    try {
      const player = new URL(this.options.url).pathname === "/mcp/player";
      await this.sdk.callTool(
        player
          ? { name: "release", arguments: {} }
          : { name: "agent", arguments: { action: "release" } }
      );
    } finally {
      await this.sdk.close();
    }
  }
}
