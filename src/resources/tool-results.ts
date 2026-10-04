import { randomUUID } from "node:crypto";
import {
  ResourceNotFoundError,
  type CallToolResult,
  type TextResourceContents,
  type BlobResourceContents,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ToolCallResult, ToolImage } from "../types.js";

export const RESULT_LIMITS = {
  inlineJsonBytes: 32768,
  inlineImages: 4,
  inlineImageBytes: 2 * 1024 * 1024,
  pageCharacters: 4096,
  retainedBytes: 32 * 1024 * 1024,
  entries: 16,
  ttlMs: 5 * 60 * 1000,
} as const;

/** The common wire contract; data remains specific to each tool/action. */
export const toolResultSchema = z
  .object({
    success: z.boolean(),
    message: z.string().optional(),
    data: z.unknown().optional(),
    error: z.string().optional(),
    code: z.string().optional(),
    outcome: z
      .enum(["completed", "not_started", "partial", "unknown", "cancelled"])
      .optional(),
    retryable: z.boolean().optional(),
    delivery: z
      .object({
        data: z.enum(["inline", "resource", "unavailable"]),
        imagesReturned: z.number().int().nonnegative(),
        imagesTotal: z.number().int().nonnegative(),
        uri: z.string().optional(),
        expiresAt: z.number().optional(),
        reason: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

type Envelope = z.infer<typeof toolResultSchema>;
interface Entry {
  owner: string;
  text: string;
  images: ToolImage[];
  bytes: number;
  expiresAt: number;
}

/** Ephemeral exact results, scoped to authenticated principal and role, never controllers. */
export class ToolResults {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly now: () => number = Date.now) {}

  clear(): void {
    this.entries.clear();
  }

  private prune(): void {
    for (const [id, entry] of this.entries)
      if (entry.expiresAt <= this.now()) this.entries.delete(id);
  }

  private retain(
    owner: string,
    text: string,
    images: ToolImage[]
  ): { uri: string; expiresAt: number } | undefined {
    this.prune();
    const bytes =
      Buffer.byteLength(text) +
      images.reduce((n, image) => n + image.data.length, 0);
    if (bytes > RESULT_LIMITS.retainedBytes) return undefined;
    let retained = [...this.entries.values()].reduce(
      (n, entry) => n + entry.bytes,
      0
    );
    while (
      this.entries.size >= RESULT_LIMITS.entries ||
      retained + bytes > RESULT_LIMITS.retainedBytes
    ) {
      const first = this.entries.entries().next().value;
      if (!first) break;
      retained -= first[1].bytes;
      this.entries.delete(first[0]);
    }
    const id = randomUUID();
    const expiresAt = this.now() + RESULT_LIMITS.ttlMs;
    this.entries.set(id, {
      owner,
      text,
      images: images.map((image) => ({ ...image })),
      bytes,
      expiresAt,
    });
    return { uri: `minecraft://results/${id}/index`, expiresAt };
  }

  format(owner: string, result: ToolCallResult): CallToolResult {
    const { images = [], ...fields } = result;
    const envelope: Envelope = { ...fields };
    if (!envelope.success) envelope.code ??= "TOOL_ERROR";
    const original = JSON.stringify(envelope);
    let inlineBytes = 0;
    const inline: ToolImage[] = [];
    for (const image of images) {
      if (
        inline.length >= RESULT_LIMITS.inlineImages ||
        inlineBytes + image.data.length > RESULT_LIMITS.inlineImageBytes
      )
        break;
      inline.push(image);
      inlineBytes += image.data.length;
    }
    const hasDeferredImages = inline.length !== images.length;
    // Reserve room for delivery metadata. The same bounded JSON envelope is
    // carried in both MCP text and structuredContent for client compatibility.
    const oversized =
      Buffer.byteLength(original) >
      RESULT_LIMITS.inlineJsonBytes - (hasDeferredImages ? 1024 : 0);
    if (oversized || hasDeferredImages) {
      const retained = this.retain(owner, original, images);
      if (oversized) {
        delete envelope.data;
        if (envelope.message)
          envelope.message = envelope.message.slice(0, 2048);
        if (envelope.error) envelope.error = envelope.error.slice(0, 2048);
        if (envelope.code) envelope.code = envelope.code.slice(0, 128);
      }
      envelope.delivery = {
        data: oversized ? (retained ? "resource" : "unavailable") : "inline",
        imagesReturned: inline.length,
        imagesTotal: images.length,
        ...(retained ?? {
          reason:
            "Result exceeds retention capacity; request smaller bounds or fewer steps. Do not replay mutations to retrieve details.",
        }),
      };
    }
    const checked = toolResultSchema.parse(envelope);
    const content: NonNullable<CallToolResult["content"]> = [
      { type: "text", text: JSON.stringify(checked) },
      ...inline.map((img) => ({ type: "image" as const, ...img })),
    ];
    if (checked.delivery?.uri)
      content.push({
        type: "resource_link",
        uri: checked.delivery.uri,
        name: "Exact tool result",
        mimeType: "application/json",
        description:
          "Read this index for paginated exact JSON and image resources. Retention is bounded; fetch promptly.",
      });
    return { isError: !checked.success, structuredContent: checked, content };
  }

  read(
    owner: string,
    id: string,
    part: string
  ): TextResourceContents | BlobResourceContents {
    this.prune();
    const entry = this.entries.get(id);
    if (!entry || entry.owner !== owner)
      throw new ResourceNotFoundError("Result unavailable or expired");
    const uri = `minecraft://results/${id}/${part}`;
    if (part === "index")
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify({
          format: "json-text-pages",
          characters: entry.text.length,
          first: `minecraft://results/${id}/data-0`,
          imageCount: entry.images.length,
          imageTemplate: `minecraft://results/${id}/image-{index}`,
          expiresAt: entry.expiresAt,
          instructions:
            "Concatenate chunk strings in next-link order, then JSON.parse for the exact original envelope. Images are separately addressable by zero-based index.",
        }),
      };
    const page = /^data-(0|[1-9]\d*)$/.exec(part);
    if (page) {
      const offset = Number(page[1]);
      if (!Number.isSafeInteger(offset) || offset >= entry.text.length)
        throw new ResourceNotFoundError("Result page unavailable");
      let end = Math.min(
        entry.text.length,
        offset + RESULT_LIMITS.pageCharacters
      );
      const last = entry.text.charCodeAt(end - 1);
      if (end < entry.text.length && last >= 0xd800 && last <= 0xdbff) end--;
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify({
          offset,
          chunk: entry.text.slice(offset, end),
          next:
            end < entry.text.length
              ? `minecraft://results/${id}/data-${end}`
              : null,
        }),
      };
    }
    const image = /^image-(0|[1-9]\d*)$/.exec(part);
    if (image) {
      const found = entry.images[Number(image[1])];
      if (found) return { uri, mimeType: found.mimeType, blob: found.data };
    }
    throw new ResourceNotFoundError("Result part unavailable");
  }
}
