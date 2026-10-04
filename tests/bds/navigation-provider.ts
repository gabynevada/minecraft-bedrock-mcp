/** Disposable navigation fixture only. Never contact a paid provider. */
const original = globalThis.fetch;
globalThis.fetch = ((input, init) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  if (url === "https://api.typesafe.ai/v1/systemone")
    throw new Error("NAVIGATION_FIXTURE_UNEXPECTED_MODEL_CALL");
  return original(input, init);
}) as typeof fetch;
