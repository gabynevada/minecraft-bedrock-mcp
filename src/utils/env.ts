/** Reads JSON from an environment variable. The parser's own error can quote
 * the text around a mistake, which may be a token, so it is not passed on. */
export function jsonFromEnv(
  name: string,
  fallback: string,
  env: Record<string, string | undefined> = process.env
): unknown {
  try {
    return JSON.parse(env[name] ?? fallback) as unknown;
  } catch {
    throw new Error(`${name} must be valid JSON`);
  }
}
