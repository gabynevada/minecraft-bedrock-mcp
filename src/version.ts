import { readFileSync } from "node:fs";

/** Source and compiled entry points both resolve the root package metadata. */
export const PROJECT_VERSION = (
  JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8")
  ) as { version: string }
).version;
