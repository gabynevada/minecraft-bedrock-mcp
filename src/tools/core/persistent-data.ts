import { z } from "zod";
import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";

/** Minecraft caps a single dynamic property string at 32 KiB. */
const MAX_VALUE_BYTES = 32 * 1024;

const key = z.string().min(1);
function scopeVariants<T extends z.ZodRawShape>(fields: T) {
  return [
    z.strictObject({ ...fields, scope: z.literal("world") }),
    z.strictObject({
      ...fields,
      scope: z.literal("player"),
      player: z.string().min(1),
    }),
  ];
}
/** One schema governs discovery, sequence preflight, and direct execution. */
export const persistentDataSchema = z.union([
  ...scopeVariants({ op: z.literal("get"), key }),
  ...scopeVariants({ op: z.literal("delete"), key }),
  ...scopeVariants({ op: z.literal("list_keys") }),
  ...scopeVariants({
    op: z.literal("set"),
    key,
    value: z
      .json()
      .refine((value) => {
        const serialized =
          typeof value === "object" ? JSON.stringify(value) : value;
        return (
          typeof serialized !== "string" ||
          Buffer.byteLength(serialized, "utf8") <= MAX_VALUE_BYTES
        );
      }, "Value exceeds the 32 KiB dynamic-property limit")
      .describe(
        "String, finite number, boolean, or JSON value; max 32 KiB when serialized"
      ),
  }),
]);

/**
 * Read/write key-value data that persists in the world save via the
 * dynamic-property API (world- or player-scoped). Objects/arrays are
 * JSON-serialized on set and parsed back on get.
 */
export class PersistentDataTool extends BaseTool {
  readonly name = "persistent_data";
  readonly description =
    "Persist key-value data in the world save (survives restarts/disconnects). Scopes: world(shared) or player(per named player). Ops: get(value or null), set(string/number/boolean/JSON object), delete(remove key), list_keys(all keys in scope). Objects are JSON-serialized; a single value is capped at 32 KiB.";

  readonly inputSchema: InputSchema = { type: "object", properties: {} };
  override readonly nativeInputSchema = persistentDataSchema;

  async execute(raw: unknown): Promise<ToolCallResult> {
    // Non-wire callers can pass cycles or BigInt; return an error rather than throw.
    let args: z.infer<typeof persistentDataSchema>;
    try {
      const parsed = this.nativeInputSchema.safeParse(raw);
      if (!parsed.success)
        return this.createErrorResponse(parsed.error.message);
      args = parsed.data;
    } catch {
      return this.createErrorResponse("Value must be serializable JSON");
    }
    return this.executeParsed(args);
  }

  protected override async executeParsed(
    args: z.infer<typeof persistentDataSchema>
  ): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    const { op, scope } = args;

    let wireValue: string | number | boolean | undefined;
    if (op === "set") {
      try {
        wireValue =
          typeof args.value === "object"
            ? JSON.stringify(args.value)
            : args.value;
      } catch {
        return this.createErrorResponse("Value must be serializable JSON");
      }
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
        ...("key" in args ? { key: args.key } : {}),
        ...(wireValue !== undefined ? { value: wireValue } : {}),
        ...("player" in args ? { playerName: args.player } : {}),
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
            raw === null ? `Key '${args.key}' is unset` : `Read '${args.key}'`;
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
      return this.createErrorResponse(
        `Persistent data error: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }
}
