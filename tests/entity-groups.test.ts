import { expect, test } from "bun:test";
import {
  EntityGroups,
  type GroupEntity,
} from "../behavior-pack/src/entity-groups.js";

const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";
const points = [
  { x: 0, y: 64, z: 0 },
  { x: 1, y: 64, z: 0 },
];
function fixture(capacity = 128) {
  let serial = 0;
  let now = 0;
  const entities = new Map<string, GroupEntity>();
  const tags = new Map<string, Set<string>>();
  const unavailable = new Set<string>();
  const removed: string[] = [];
  const failTags = new Set<number>();
  const spawnOptions: Array<{ initialPersistence: true }> = [];
  const failRemoval = new Set<string>();
  const registry = new EntityGroups(
    {
      spawn(typeId, location, options) {
        spawnOptions.push(options);
        const index = serial++;
        const id = `entity-${index}`;
        const entity: GroupEntity = {
          id,
          typeId,
          location,
          isValid: true,
          addTag(tag) {
            if (failTags.has(index)) throw new Error("Tag rejected");
            tags.get(id)!.add(tag);
            return true;
          },
          remove() {
            if (failRemoval.has(id)) throw new Error("Remove rejected");
            removed.push(id);
            entity.isValid = false;
            entities.delete(id);
          },
        };
        tags.set(id, new Set());
        entities.set(id, entity);
        return entity;
      },
      get: (id) => (unavailable.has(id) ? undefined : entities.get(id)),
      checkpoint: () => undefined,
    },
    () => now,
    capacity
  );
  return {
    registry,
    entities,
    tags,
    unavailable,
    removed,
    failTags,
    spawnOptions,
    failRemoval,
    advance: () => {
      now += 600_001;
    },
  };
}

test("owned cleanup uses exact IDs despite a copied group tag", async () => {
  const f = fixture();
  const a = await f.registry.spawn("admin:a", first, "minecraft:pig", points);
  const b = await f.registry.spawn("admin:a", second, "minecraft:pig", points);
  expect(f.spawnOptions).toEqual(
    Array.from({ length: 4 }, () => ({ initialPersistence: true }))
  );
  f.entities.get(b.entity_ids[0]!)!.addTag(`mcp_group_${first}`);
  expect(f.registry.remove("admin:a", first)).toMatchObject({
    removed: 2,
    complete: true,
  });
  expect(f.removed).toEqual(a.entity_ids);
  expect(f.registry.query("admin:a", second).count).toBe(2);
  expect(f.registry.remove("admin:a", first)).toMatchObject({
    removed: 0,
    complete: true,
  });
});

test("another principal cannot inspect or remove an owned group", async () => {
  const f = fixture();
  await f.registry.spawn("admin:a", first, "minecraft:pig", points);
  expect(() => f.registry.query("admin:b", first)).toThrow(
    "ENTITY_GROUP_NOT_FOUND"
  );
  expect(() => f.registry.remove("admin:b", first)).toThrow(
    "ENTITY_GROUP_NOT_FOUND"
  );
  await expect(
    f.registry.spawn("admin:b", first, "minecraft:pig", points)
  ).rejects.toThrow("ENTITY_GROUP_NOT_FOUND");
  expect(f.removed).toEqual([]);
});

test("a duplicate native spawn receipt never creates another wave", async () => {
  const f = fixture();
  const a = await f.registry.spawn("admin:a", first, "minecraft:pig", points);
  expect(
    (await f.registry.spawn("admin:a", first, "minecraft:pig", points))
      .entity_ids
  ).toEqual(a.entity_ids);
  expect(f.entities.size).toBe(2);
  await expect(
    f.registry.spawn("admin:a", first, "minecraft:cow", points)
  ).rejects.toThrow("ENTITY_GROUP_CONFLICT");
});

test("unavailable entities and failed removals remain tracked for exact retry", async () => {
  const f = fixture();
  const a = await f.registry.spawn("admin:a", first, "minecraft:pig", points);
  f.unavailable.add(a.entity_ids[0]!);
  f.failRemoval.add(a.entity_ids[1]!);
  const partial = f.registry.remove("admin:a", first);
  expect(partial.complete).toBe(false);
  expect(partial.entity_ids).toEqual(a.entity_ids);
  expect(partial.unavailable_ids).toEqual([a.entity_ids[0]!]);
  expect(partial.failures).toHaveLength(1);
  f.unavailable.clear();
  f.failRemoval.clear();
  expect(f.registry.remove("admin:a", first)).toMatchObject({
    removed: 2,
    complete: true,
  });
});

test("tag failures clean up the exact spawn, retaining IDs if cleanup also fails", async () => {
  const f = fixture();
  f.failTags.add(0);
  f.failTags.add(1);
  f.failRemoval.add("entity-1");
  const result = await f.registry.spawn(
    "admin:a",
    first,
    "minecraft:pig",
    points
  );
  expect(result.failures).toHaveLength(2);
  expect(result.entity_ids).toEqual(["entity-1"]);
  expect(f.removed).toEqual(["entity-0"]);
  f.failRemoval.clear();
  expect(f.registry.remove("admin:a", first).complete).toBe(true);
});

test("capacity never evicts live groups; empty receipts expire", async () => {
  const f = fixture(1);
  await f.registry.spawn("admin:a", first, "minecraft:pig", points);
  f.advance();
  await expect(
    f.registry.spawn("admin:a", second, "minecraft:pig", points)
  ).rejects.toThrow("ENTITY_GROUP_CAPACITY");
  expect(f.registry.query("admin:a", first).count).toBe(2);
  f.registry.remove("admin:a", first);
  f.advance();
  expect(
    (await f.registry.spawn("admin:a", second, "minecraft:pig", points)).spawned
  ).toBe(2);
});

test("confirmed native death releases IDs and eventually frees group capacity", async () => {
  const f = fixture(1);
  const a = await f.registry.spawn("admin:a", first, "minecraft:pig", points);
  for (const id of a.entity_ids) f.registry.confirmedDeath(id);
  expect(f.registry.query("admin:a", first).entity_ids).toEqual([]);
  f.advance();
  expect(
    (await f.registry.spawn("admin:a", second, "minecraft:pig", points)).spawned
  ).toBe(2);
});
