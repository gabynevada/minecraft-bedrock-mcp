import { WebSocket } from "ws";

// Tool type definitions (kept for compatibility with existing tools)
// Note: When using the MCP SDK, these are mainly used internally by the tools and are registered with the SDK as Zod schemas

/**
 * Interface defining the basic information of an MCP tool
 * Contains the information an AI/LLM needs to understand the tool
 *
 * @interface Tool
 */
export interface Tool {
  name: string;
  description: string;
  inputSchema: InputSchema;
}

/**
 * Interface defining the JSON Schema for a tool's input parameters
 * Describes the tool argument types, required fields, constraints, etc.
 *
 * @interface InputSchema
 */
export interface InputSchema {
  type: string;
  properties: Record<string, Property>;
  required?: string[];
}

/**
 * JSON Schema property definition
 * Describes the type, description, and constraints of each parameter
 *
 * @interface Property
 */
export interface Property {
  type: string;
  description: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  default?: unknown;
  items?: Property;
  properties?: Record<string, Property>;
  required?: string[];
}

// Server type definitions

/**
 * Information about the connected Minecraft player
 * Holds the WebSocket connection and player identification info
 *
 * @interface ConnectedPlayer
 */
export interface ConnectedPlayer {
  ws: WebSocket | null;
  name: string;
  id: string;
}

/**
 * Type definition for a tool execution result
 * A unified result format that includes a success/failure status, a message, and data
 *
 * @interface ToolCallResult
 */
/**
 * Arbitrary, tool-defined payload returned alongside a result.
 *
 * Tools attach heterogeneous data (objects, arrays, primitives), so this is
 * intentionally `unknown` rather than `any`: it accepts any value but forces
 * consumers to narrow before indexing.
 */
export type ToolCallData = unknown;

/** A rendered image returned to the MCP client as an image content block. */
export interface ToolImage {
  /** Base64-encoded image bytes. */
  data: string;
  mimeType: "image/png";
}

export interface ToolCallResult {
  success: boolean;
  message?: string;
  data?: ToolCallData;
  error?: string;
  /** Stable machine-readable failure classification, when known. */
  code?: string;
  /** Completion certainty, independent from transport delivery. */
  outcome?: "completed" | "not_started" | "partial" | "unknown" | "cancelled";
  /** Whether replaying this exact operation is safe. Omission makes no guarantee. */
  retryable?: boolean;
  /** Images appended after the text content (e.g. scan renders). */
  images?: ToolImage[];
}
