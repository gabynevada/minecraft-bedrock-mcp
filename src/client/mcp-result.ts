import { toolResultSchema, RESULT_LIMITS } from "../resources/tool-results.js";

/** Retrieve the original envelope without replaying the tool (possibly a mutation). */
export async function readToolEnvelope(
  response: { structuredContent?: unknown },
  readResource: (uri: string) => Promise<unknown>,
  name: string
) {
  let envelope = toolResultSchema.parse(response.structuredContent);
  if (envelope.delivery?.data === "unavailable")
    throw new Error(
      `${name}: exact result unavailable: ${envelope.delivery.reason ?? "retention limit"}`
    );
  if (envelope.delivery?.data === "resource") {
    const indexUri = envelope.delivery.uri;
    if (!indexUri || !/^minecraft:\/\/results\/[^/]+\/index$/.test(indexUri))
      throw new Error(`${name}: missing or invalid result index`);
    const prefix = indexUri.slice(0, -"index".length);
    const read = async (uri: string): Promise<Record<string, unknown>> => {
      if (!uri.startsWith(prefix))
        throw new Error(`${name}: result page escaped resource`);
      const resource = (await readResource(uri)) as {
        contents?: Array<{ uri?: string; text?: string }>;
      };
      const text = resource.contents?.find((part) => part.uri === uri)?.text;
      if (typeof text !== "string")
        throw new Error(`${name}: missing result resource text`);
      const value: unknown = JSON.parse(text);
      if (value === null || typeof value !== "object")
        throw new Error(`${name}: malformed result resource`);
      return value as Record<string, unknown>;
    };
    const index = await read(indexUri);
    if (
      index["format"] !== "json-text-pages" ||
      typeof index["characters"] !== "number" ||
      !Number.isSafeInteger(index["characters"]) ||
      index["characters"] < 1 ||
      index["characters"] > RESULT_LIMITS.retainedBytes
    )
      throw new Error(`${name}: invalid result index length/format`);
    let uri: unknown = index["first"],
      text = "";
    const visited = new Set<string>();
    while (uri !== null) {
      if (
        typeof uri !== "string" ||
        !/^data-(0|[1-9]\d*)$/.test(uri.slice(prefix.length)) ||
        visited.has(uri)
      )
        throw new Error(`${name}: invalid/cyclic result pagination`);
      visited.add(uri);
      const page = await read(uri);
      if (
        page["offset"] !== text.length ||
        typeof page["chunk"] !== "string" ||
        page["chunk"].length === 0
      )
        throw new Error(`${name}: invalid result page offset/chunk`);
      text += page["chunk"];
      if (text.length > index["characters"])
        throw new Error(`${name}: oversized result pages`);
      uri = page["next"];
    }
    if (text.length !== index["characters"])
      throw new Error(`${name}: truncated result pages`);
    envelope = toolResultSchema.parse(JSON.parse(text));
  }
  return envelope;
}
export async function readToolData<T>(
  response: { structuredContent?: unknown },
  readResource: (uri: string) => Promise<unknown>,
  name: string
): Promise<T> {
  const envelope = await readToolEnvelope(response, readResource, name);
  if (!envelope.success)
    throw new Error(
      `${name}: ${envelope.message ?? envelope.code ?? "Tool failed"}`
    );
  if (!("data" in envelope))
    throw new Error(`${name}: successful result has no data`);
  return envelope.data as T;
}

/** Resource errors are outside any tool retry loop. */
export function sdkEnvelope(
  sdk: Partial<
    Pick<import("@modelcontextprotocol/client").Client, "readResource">
  >,
  response: { structuredContent?: unknown },
  name: string,
  signal?: AbortSignal
) {
  return readToolEnvelope(
    response,
    async (uri) => {
      signal?.throwIfAborted();
      if (!sdk.readResource)
        throw new Error(`Result reader unavailable for ${uri}`);
      try {
        const page = await sdk.readResource(
          { uri },
          signal ? { signal } : undefined
        );
        signal?.throwIfAborted();
        return page;
      } catch (error) {
        signal?.throwIfAborted();
        throw new Error(
          `Cannot retrieve ${uri}. Do not replay the operation.`,
          { cause: error }
        );
      }
    },
    name
  );
}
