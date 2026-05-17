import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";

/** Minecraft caps a single dynamic property string at 32 KiB. */
const MAX_VALUE_BYTES = 32 * 1024;

/**
 * Read/write key-value data that persists in the world save via the
 * dynamic-property API (world- or player-scoped). Objects/arrays are
 * JSON-serialized on set and parsed back on get.
 */
export class PersistentDataTool extends BaseTool {
  readonly name = "persistent_data";
  readonly description =
    "Persist key-value data in the world save (survives restarts/disconnects). Scopes: world(shared) or player(per named player). Ops: get(value or null), set(string/number/boolean/JSON object), delete(remove key), list_keys(all keys in scope). Objects are JSON-serialized; a single value is capped at 32 KiB.";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      op: {
        type: "string",
        description: "Operation to perform",
        enum: ["get", "set", "delete", "list_keys"],
      },
      scope: {
        type: "string",
        description: "Storage scope",
        enum: ["world", "player"],
      },
      key: {
        type: "string",
        description: "Property key (required for get/set/delete)",
      },
      value: {
        type: "string",
        description:
          "Value for set. JSON-encode objects/arrays; numbers/booleans accepted as-is.",
      },
      player: {
        type: "string",
        description: "Player name (required when scope=player)",
      },
    },
    required: ["op", "scope"],
  };

  async execute(args: {
    op: string;
    scope: string;
    key?: string;
    value?: string | number | boolean | object;
    player?: string;
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    const op = args.op as "get" | "set" | "delete" | "list_keys";
    const scope = args.scope as "world" | "player";

    if (scope === "player" && !args.player) {
      return this.createErrorResponse("player is required when scope=player");
    }
    if ((op === "get" || op === "set" || op === "delete") && !args.key) {
      return this.createErrorResponse(`key is required for op '${op}'`);
    }

    let wireValue: string | number | boolean | undefined;
    if (op === "set") {
      if (args.value === undefined) {
        return this.createErrorResponse("value is required for set");
      }
      wireValue =
        typeof args.value === "object"
          ? JSON.stringify(args.value)
          : args.value;
      if (
        typeof wireValue === "string" &&
        Buffer.byteLength(wireValue, "utf8") > MAX_VALUE_BYTES
      ) {
        return this.createErrorResponse(
          `Value exceeds the 32 KiB dynamic-property limit.`
        );
      }
    }

    try {
      const r = await this.world.persistOp({
        op,
        scope,
        ...(args.key ? { key: args.key } : {}),
        ...(wireValue !== undefined ? { value: wireValue } : {}),
        ...(args.player ? { playerName: args.player } : {}),
      });

      if (r.statusCode < 0) {
        return this.createErrorResponse(
          r.statusMessage || "persistent_data operation failed"
        );
      }

      const data = (r.data ?? {}) as Record<string, unknown>;
      let message: string;
      let extra: Record<string, unknown> = data;

      switch (op) {
        case "get": {
          const raw = data["value"];
          let parsed = raw;
          if (typeof raw === "string") {
            try {
              parsed = JSON.parse(raw) as unknown;
            } catch {
              parsed = raw;
            }
          }
          extra = { value: parsed };
          message =
            raw === null
              ? `Key '${args.key}' is unset`
              : `Read '${args.key}'`;
          break;
        }
        case "set":
          message = `Set '${args.key}' (${scope})`;
          break;
        case "delete":
          message = `Deleted '${args.key}' (${scope})`;
          break;
        case "list_keys":
          message = `${(data["keys"] as unknown[] | undefined)?.length ?? 0} key(s) in ${scope} scope`;
          break;
      }

      return {
        success: true,
        message,
        data: { op, scope, ...extra, timestamp: Date.now() },
      };
    } catch (error) {
      return {
        success: false,
        message: `Persistent data error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
