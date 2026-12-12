import type { ToolCallResult, ToolImage } from "../types.js";
import type { SequenceStep } from "../tools/base/tool.js";
import { RECEIPT_BYTES, type ReserveSequenceBytes } from "./sequence-budget.js";
import { RESULT_LIMITS } from "../contracts/tool-result.js";

export const RETAINED_BYTES = RESULT_LIMITS.retainedBytes;
// Reserve space for up to 100 compact receipts, delimiters and envelope fields.
const DETAIL_BYTES = RETAINED_BYTES - RECEIPT_BYTES;
const entries = new WeakMap<
  object,
  { parts: string[]; metadata: Record<string, unknown> }
>();

/** Keep only serialized child details and the bounded image list between steps.
 * Direct consumers get ordinary records on demand. The MCP formatter can page
 * the serialized records without parsing and copying the whole sequence. */
export class SequenceResults {
  constructor(private readonly reserve: ReserveSequenceBytes) {}
  private readonly parts: string[] = [];
  readonly images: ToolImage[] = [];
  private bytes = 0;
  private omitted = 0;
  private missingImages = 0;
  private summary = "";
  unknown = false;

  get length() {
    return this.parts.length;
  }

  append(step: SequenceStep, attempts: number, result: ToolCallResult) {
    const index = this.length;
    const { images = [], ...detail } = result;
    const imageStart = this.images.length;
    this.unknown ||= result.outcome === "unknown";
    if (this.summary.length < 4096)
      this.summary += (
        "\nStep " +
        (index + 1) +
        ": " +
        (result.message ?? "Executed").slice(0, 4096)
      ).slice(0, 4096 - this.summary.length);
    const header = {
      index,
      type: step.type,
      ...(typeof step["tool"] === "string" ? { tool: step["tool"] } : {}),
      attempts,
    };
    let record: string | undefined;
    try {
      record = JSON.stringify({
        ...header,
        ...detail,
        imageStart,
        imageCount: images.length,
      });
    } catch {
      // An unserializable child must not erase earlier mutation receipts.
    }
    const bytes =
      Buffer.byteLength(record ?? "") +
      images.reduce((sum, img) => sum + Buffer.byteLength(img.data), 0);
    const fits =
      !!record &&
      this.bytes + bytes <= DETAIL_BYTES &&
      imageStart + images.length <= 1000;
    if (record && fits && this.reserve(bytes)) {
      this.bytes += bytes;
      this.parts.push(record);
      this.images.push(...images);
      return;
    }
    this.omitted++;
    this.missingImages += images.length;
    this.parts.push(
      JSON.stringify({
        ...header,
        type: step.type.slice(0, 128),
        tool: header.tool?.slice(0, 128),
        success: detail.success,
        code: detail.code?.slice(0, 128),
        outcome: detail.outcome,
        retryable: detail.retryable,
        message: detail.message?.slice(0, 512),
        imageStart,
        imageCount: 0,
        omittedImages: images.length,
        detailsOmitted: true,
        ...(fits ? { omissionReason: "sequence_capacity" } : {}),
      })
    );
  }

  message() {
    return (
      this.summary +
      (this.omitted
        ? "\nSome step details could not be retained. Do not replay mutations to retrieve them."
        : "")
    );
  }

  finish(metadata: Record<string, unknown>) {
    const parts = this.parts;
    const summary = {
      ...metadata,
      ...(this.omitted
        ? { omittedSteps: this.omitted, omittedImages: this.missingImages }
        : {}),
    };
    const data = {
      ...summary,
      get results() {
        return parts.map((part) => JSON.parse(part) as Record<string, unknown>);
      },
    };
    entries.set(data, { parts, metadata: summary });
    return data;
  }
}

/** A page crosses at most 100 step boundaries. Never join all retained JSON. */
export class ResultText {
  readonly bytes: number;
  readonly length: number;
  private readonly chunks: string[];
  constructor(fields: { success: boolean; data?: unknown }) {
    const { data, ...rest } = fields;
    const sequence =
      data && typeof data === "object" ? entries.get(data) : undefined;
    if (sequence) {
      const { parts, metadata } = sequence;
      this.chunks = [
        JSON.stringify(rest).slice(0, -1) +
          ',"data":' +
          JSON.stringify(metadata).slice(0, -1) +
          ',"results":[',
      ];
      for (const [i, part] of parts.entries()) {
        if (i) this.chunks.push(",");
        this.chunks.push(part);
      }
      this.chunks.push("]}}");
    } else this.chunks = [JSON.stringify(fields)];
    this.length = this.chunks.reduce((n, s) => n + s.length, 0);
    this.bytes = this.chunks.reduce((n, s) => n + Buffer.byteLength(s), 0);
  }
  slice(start: number, end: number) {
    let result = "";
    for (const chunk of this.chunks) {
      if (start < chunk.length) result += chunk.slice(Math.max(0, start), end);
      start -= chunk.length;
      end -= chunk.length;
      if (end <= 0) break;
    }
    return result;
  }
}
