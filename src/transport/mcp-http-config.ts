import { z } from "zod";

const milliseconds = z.number().int().min(1).max(2_147_483_647);
export const httpLifecycleSchema = z.object({
  controllerIdleMs: milliseconds.default(60_000),
  sweepIntervalMs: milliseconds.default(5_000),
  keepAliveMs: milliseconds.default(15_000),
  maxInFlight: z.number().int().min(1).max(4096).default(128),
  maxControllers: z.number().int().min(1).max(4096).default(32),
});
export type HttpLifecycleOptions = z.input<typeof httpLifecycleSchema>;

/** Fail at startup on invalid configuration instead of silently disabling cleanup. */
export function httpLifecycleFromEnv(
  env: Record<string, string | undefined> = process.env
): z.output<typeof httpLifecycleSchema> {
  const value = (name: string): number | undefined => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return undefined;
    if (!/^\d+$/.test(raw.trim()))
      throw new Error(`${name} must be an integer`);
    return Number(raw);
  };
  return httpLifecycleSchema.parse({
    controllerIdleMs: value("MCP_CONTROLLER_IDLE_MS"),
    keepAliveMs: value("MCP_SSE_KEEP_ALIVE_MS"),
    maxInFlight: value("MCP_MAX_IN_FLIGHT"),
    maxControllers: value("MCP_MAX_CONTROLLERS"),
  });
}
