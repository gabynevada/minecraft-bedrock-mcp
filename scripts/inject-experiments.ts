#!/usr/bin/env bun
/**
 * Enable the "Beta APIs" (Script API) experiment in a Bedrock level.dat.
 *
 * itzg/minecraft-bedrock-server cannot toggle world experiments, and the
 * behavior pack's @minecraft/server[-net] imports refuse to load without it.
 * So we edit level.dat directly: it is little-endian NBT prefixed with an
 * 8-byte header (uint32LE storage-version, uint32LE payload-length).
 * prismarine-nbt detects and strips that header on parse; we re-add it with
 * the original version and the new payload length on write.
 *
 * Usage:  bun scripts/inject-experiments.ts <path/to/level.dat>
 */

import { readFileSync, writeFileSync } from "node:fs";
import nbt from "prismarine-nbt";

const path = process.argv[2];
if (!path) {
  console.error("usage: bun scripts/inject-experiments.ts <level.dat>");
  process.exit(2);
}

const raw = readFileSync(path);
if (raw.length < 8) {
  console.error(`level.dat too small (${raw.length}B) — not a level.dat`);
  process.exit(1);
}
const storageVersion = raw.readUInt32LE(0);

const { parsed } = await nbt.parse(raw);
const root = parsed.value as Record<string, unknown>;

// The experiments compound. "gametest" is the Script API ("Beta APIs")
// toggle; the two flags tell BDS the world was knowingly saved with an
// experiment on (without them BDS may refuse to load it).
root["experiments"] = {
  type: "compound",
  value: {
    gametest: { type: "byte", value: 1 },
    experiments_ever_used: { type: "byte", value: 1 },
    saved_with_toggled_experiments: { type: "byte", value: 1 },
  },
};

const body = nbt.writeUncompressed(parsed, "little");
const header = Buffer.alloc(8);
header.writeUInt32LE(storageVersion, 0);
header.writeUInt32LE(body.length, 4);
writeFileSync(path, Buffer.concat([header, body]));

console.error(
  `injected experiments.gametest=1 into ${path} ` +
    `(storageVersion=${storageVersion}, body=${body.length}B)`
);
