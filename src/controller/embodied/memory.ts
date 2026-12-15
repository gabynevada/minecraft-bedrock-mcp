import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { playerNamePattern, visiblePlayers } from "./social.js";
import type { Frame } from "./transport.js";

const time = z.number().int().nonnegative();
const schema = z.strictObject({
  version: z.literal(1),
  episodes: z
    .array(
      z.strictObject({
        at: time,
        skill: z.string().max(48),
        result: z.enum(["completed", "failed", "unknown"]),
      })
    )
    .max(16),
  // All bearings describe the moment of sighting, never a current waypoint.
  sightings: z
    .array(
      z.strictObject({
        at: time,
        block: z.string().max(128),
        yaw: z.number(),
        distance: z.number(),
      })
    )
    .max(12),
  people: z
    .array(
      z.strictObject({
        name: z.string().regex(playerNamePattern),
        at: time,
        yaw: z.number().min(-180).max(180),
        distance: z.number().nonnegative(),
      })
    )
    .max(12)
    .default([]),
  conversations: z
    .array(
      z.strictObject({
        at: time,
        from: z.string().max(160),
        message: z.string().max(160),
      })
    )
    .max(8),
  experience: z
    .array(
      z.strictObject({
        skill: z.string().max(48),
        completed: time,
        failed: time,
      })
    )
    .max(32),
});
export type Memory = z.output<typeof schema>;
export function emptyMemory(): Memory {
  return {
    version: 1,
    episodes: [],
    sightings: [],
    conversations: [],
    people: [],
    experience: [],
  };
}

export function remember(m: Memory, frame: Frame, now: number) {
  const { view } = frame;
  for (const { name, yaw, distance } of visiblePlayers(frame)
    .slice(0, 12)
    .reverse()) {
    m.people = m.people
      .filter((e) => e.name.toLowerCase() !== name.toLowerCase())
      .slice(-11);
    m.people.push({ name, yaw, distance, at: now });
  }
  const landmarks = new Map<string, Frame["view"]["blocks"][number]>();
  for (const seen of view.blocks) {
    if (
      !/^minecraft:(oak_log|water|crafting_table|oak_planks|lava|fire|cactus|magma|campfire|powder_snow|ladder|(?:\w+_)?fence_gate|\w+_(?:door|stairs))$/.test(
        seen.block
      )
    )
      continue;
    const nearest = landmarks.get(seen.block);
    if (!nearest || seen.distance < nearest.distance)
      landmarks.set(seen.block, seen);
  }
  for (const [type, seen] of landmarks) {
    const latest = m.sightings
      .slice()
      .reverse()
      .find((s) => s.block === type);
    if (latest && now - latest.at < 30000) continue;
    m.sightings = m.sightings.slice(-11);
    m.sightings.push({
      at: now,
      block: type,
      yaw: seen.yaw,
      distance: seen.distance,
    });
  }
  for (const e of view.events)
    if (
      e.kind === "chat" &&
      !m.conversations.some(
        (c) =>
          c.from === e.from && c.message === e.message && now - c.at < 60000
      )
    ) {
      m.conversations = m.conversations.slice(-7);
      m.conversations.push({ at: now, from: e.from, message: e.message });
    }
}

export function record(
  m: Memory,
  skill: string,
  result: Memory["episodes"][number]["result"]
) {
  m.episodes = m.episodes.slice(-15);
  m.episodes.push({ at: Date.now(), skill, result });
  if (result === "unknown") return;
  let stats = m.experience.find((s) => s.skill === skill);
  if (!stats) {
    stats = { skill, completed: 0, failed: 0 };
    m.experience = m.experience.slice(-31);
    m.experience.push(stats);
  }
  stats[result]++;
}

export interface MemoryStore {
  load(): Promise<Memory>;
  save(memory: Memory): Promise<void>;
}
/** Never key a file by a display name. Rotating credentials starts fresh. */
export function embodiedMemory(
  directory: string,
  url: string,
  token: string
): MemoryStore {
  const key = createHash("sha256")
    .update(JSON.stringify([new URL(url).href, token]))
    .digest("hex");
  return fileMemory(directory, key);
}

/** Hosted characters are provisioned without a player token. Keep this
 * namespace separate from CLI histories, even when sharing a directory. */
export function hostedMemory(directory: string, agentId: string) {
  return fileMemory(
    directory,
    "hosted-" + createHash("sha256").update(agentId).digest("hex")
  );
}
function fileMemory(
  directory: string,
  key: string
): MemoryStore & { remove(): Promise<void> } {
  const file = join(directory, key + ".json");
  return {
    remove: () => rm(file, { force: true }),
    async load() {
      try {
        return schema.parse(JSON.parse(await readFile(file, "utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return emptyMemory();
        throw new Error("PLAYER_MEMORY_UNREADABLE", { cause: error });
      }
    },
    async save(memory) {
      const data = JSON.stringify(schema.parse(memory));
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temp = file + "." + randomUUID();
      try {
        await writeFile(temp, data, { flag: "wx", mode: 0o600 });
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
    },
  };
}
