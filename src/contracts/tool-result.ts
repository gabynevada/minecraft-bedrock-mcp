import { z } from "zod";

export const RESULT_LIMITS = {
  inlineJsonBytes: 32768,
  inlineImages: 4,
  inlineImageBytes: 2 * 1024 * 1024,
  pageCharacters: 16384,
  pageBytes: 32768,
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

export type Envelope = z.infer<typeof toolResultSchema>;
