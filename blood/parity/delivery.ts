/** Checks of the two places where a result names something else: the rest of a large result, and
 * the receipt of a task that got no answer. Also shows where two results differ. */
import assert from "node:assert/strict";
import type { Json, JsonObject } from "./bridges.js";

const RESULT = /^minecraft:\/\/results\/[0-9a-f-]{36}\/index$/;

/** The address of a result that was kept, and the short result without what is random in it. */
export function keptResult(
  envelope: JsonObject
): { uri: string; short: JsonObject } | undefined {
  const given = envelope["delivery"] as JsonObject | undefined;
  if (typeof given?.["uri"] !== "string") return undefined;
  const { uri, expiresAt, ...delivery } = given;
  assert.match(uri as string, RESULT);
  const left = (expiresAt as number) - Date.now();
  assert(left > 240_000 && left <= 300_002, `expires in ${left} ms`);
  return { uri: uri as string, short: { ...envelope, delivery } };
}

/** Replaces the receipts that a result names by the place of their task among those of the call. A
 * task that the pack never got is called unsent. */
export function hideReceipts<T extends Json>(value: T, ids: string[]): T {
  const text = JSON.stringify(value).replace(
    /minecraft:\/\/operations\/([\w-]+)/g,
    (_, id: string) => {
      const i = ids.indexOf(id);
      return `receipt of ${i < 0 ? "an unsent task" : `task ${i}`}`;
    }
  );
  return JSON.parse(text) as T;
}

/** Replaces the port of the bridge's pack where a message names it. Another port stays. */
export function hidePort<T extends Json>(value: T, packUrl: string): T {
  const { port } = new URL(packUrl);
  const text = JSON.stringify(value).replaceAll(
    `can reach port ${port}.`,
    "can reach port PACK."
  );
  return JSON.parse(text) as T;
}

/** Shows where two values begin to differ. */
export function difference(ts: unknown, blood: unknown): string {
  const [a, b] = [ts, blood].map((value) =>
    typeof value === "string" ? value : (JSON.stringify(value) ?? "nothing")
  );
  let same = 0;
  while (same < a!.length && a![same] === b![same]) same++;
  const from = Math.max(0, same - 150);
  return `, from character ${same}\n    TypeScript ${a!.slice(from, same + 350)}\n    Blood      ${b!.slice(from, same + 350)}`;
}
