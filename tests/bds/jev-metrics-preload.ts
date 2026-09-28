/** Test-only Bun preload. Records Jev timing/answers, never credentials or observation payloads. */
const nativeFetch = globalThis.fetch;
let sequence = 0;
globalThis.fetch = (async (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1]
) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  if (url !== "https://api.typesafe.ai/v1/systemone")
    return nativeFetch(input, init);
  // Keep offered option IDs for diagnosing missing choices; never record headers
  // or the shared observation payload.
  const request =
    typeof init?.body === "string"
      ? (JSON.parse(init.body) as {
          questions?: Record<string, { criteria?: Record<string, string> }>;
        })
      : {};
  const offered = Object.fromEntries(
    Object.entries(request.questions ?? {}).map(([key, q]) => [
      key,
      Object.keys(q.criteria ?? {}),
    ])
  );
  const id = ++sequence,
    startedAt = Date.now(),
    started = performance.now();
  const emit = (data: Record<string, unknown>) =>
    console.log(
      "JEV_METRIC " +
        JSON.stringify({
          id,
          started_at: startedAt,
          offered_options: offered,
          elapsed_ms: performance.now() - started,
          ...data,
        })
    );
  try {
    const response = await nativeFetch(input, init);
    void response
      .clone()
      .json()
      .then((value: unknown) => {
        const body = value as {
          model?: string;
          usage?: { input_tokens?: number };
          answers?: Record<
            string,
            {
              choice?: string;
              confidence?: number;
              probabilities?: Record<string, number>;
            }
          >;
        };
        emit({
          status: response.status,
          model: body.model,
          input_tokens: body.usage?.input_tokens,
          answers: Object.fromEntries(
            Object.entries(body.answers ?? {}).map(([key, answer]) => [
              key,
              {
                choice: answer.choice,
                confidence: answer.confidence,
                probabilities: answer.probabilities,
              },
            ])
          ),
        });
      })
      .catch(() => emit({ status: response.status, unreadable_body: true }));
    return response;
  } catch (e) {
    emit({ failed: true, aborted: init?.signal?.aborted ?? false });
    throw e;
  }
}) as typeof fetch;
