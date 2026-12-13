import { test, expect } from "bun:test";
import { encodePng } from "../src/utils/render/png.js";
import { JevDecisionProvider } from "../src/controller/jev.js";
import { EmbodiedAgentController } from "../src/controller/embodied/controller.js";
import { usablePicture } from "../src/controller/embodied/vision.js";
import { emptyMemory } from "../src/controller/embodied/memory.js";
import type {
  Frame,
  PlayerTransport,
} from "../src/controller/embodied/transport.js";

const png = Buffer.from(
  encodePng(300, 300, new Uint8Array(300 * 300 * 3))
).toString("base64");
const decision = { choice: "inspect", confidence: 1 };
test("only image decisions reference a PNG asset and enable Jev image processing", async () => {
  const requests: RequestInit[] = [];
  const provider = new JevDecisionProvider({
    apiKey: "test",
    fetch: (async (_url, init) => {
      requests.push(init!);
      return Response.json({
        model: "jev-1.14.0",
        usage: { input_tokens: 25 },
        answers: {
          action: {
            ...decision,
            type: "choice",
            probabilities: { inspect: 1 },
          },
        },
      });
    }) as typeof fetch,
  });
  const state = { label: "first_person" };
  for (const context of [
    { agentId: "Pip", firstPersonPng: png },
    { agentId: "Pip" },
  ])
    await provider.choose(
      state,
      { inspect: "Look down" },
      new AbortController().signal,
      context
    );
  const [picture, plain] = requests;
  expect(new Headers(picture?.headers).get("TypeSafe-Danger-Zone-Images")).toBe(
    "true"
  );
  if (typeof picture?.body !== "string" || typeof plain?.body !== "string")
    throw Error("Expected JSON bodies");
  const body = JSON.parse(picture.body);
  expect(body.state.observation).toEqual(state);
  expect(body.assets).toEqual({
    [body.state.earlier_first_person_view]: {
      type: "image",
      format: "png",
      data_base64: png,
    },
  });
  expect(new Headers(plain?.headers).has("TypeSafe-Danger-Zone-Images")).toBe(
    false
  );
  expect(JSON.parse(plain.body).state).toEqual(state);
  expect(JSON.parse(plain.body)).not.toHaveProperty("assets");
});

function fixture() {
  const seen: Frame = {
    view: {
      name: "Pip",
      lifecycle: "alive",
      on_ground: true,
      pitch: 0,
      cursor: 0,
      action: null,
      crosshair: null,
      crosshair_entity: null,
      blocks: [],
      visible: [],
      events: [],
    },
    inventory: { selected_slot: 0, slots: [] },
  };
  const client: PlayerTransport = {
    observe: async () => structuredClone(seen),
    act: async () => "completed",
    glance: async () => {
      seen.view.cursor++;
      return { frame: structuredClone(seen), png };
    },
  };
  return { client, seen };
}

test("images are opt-in, short lived and paired with fresh structured observations", async () => {
  const { client } = fixture();
  const images: (string | undefined)[] = [];
  const cursors: number[] = [];
  const journal: string[] = [];
  const controller = new EmbodiedAgentController(
    client,
    {
      async choose(state, _, __, context) {
        images.push(context?.firstPersonPng);
        cursors.push((state as { observed: Frame }).observed.view.cursor);
        return decision;
      },
    },
    {
      load: async () => emptyMemory(),
      save: async (m) => {
        journal.push(JSON.stringify(m));
      },
    }
  );
  expect(await controller.run({ max_actions: 1 })).toMatchObject({
    vision_attempts: 0,
    vision_requests: 0,
  });
  expect(
    await controller.run({ max_actions: 2, vision: "auto" })
  ).toMatchObject({ vision_attempts: 1, vision_requests: 1 });
  expect(images).toEqual([undefined, png, undefined]);
  expect(cursors).toEqual([0, 1, 1]);
  expect(journal.join("")).not.toContain(png);
});

test("bad frames and camera failure fall back to structured decisions", async () => {
  const bad = Buffer.from(png, "base64");
  bad.writeUInt32BE(279, 16);
  expect(usablePicture(bad.toString("base64"))).toBe(false);
  expect(usablePicture(png.slice(0, -8))).toBe(false);
  for (const picture of [
    async () => "bad!",
    async () => {
      throw new Error("Unavailable");
    },
  ]) {
    const { client } = fixture();
    const seen: (string | undefined)[] = [];
    const controller = new EmbodiedAgentController(
      {
        ...client,
        glance: async (signal) => ({
          frame: await client.observe(signal),
          png: await picture(),
        }),
      },
      {
        async choose(_, __, ___, context) {
          seen.push(context?.firstPersonPng);
          return decision;
        },
      }
    );
    const result = await controller.run({ vision: "auto", max_actions: 1 });
    expect(result).toMatchObject({
      vision_attempts: 1,
      vision_requests: 0,
      actions: 1,
    });
    expect(seen).toEqual([undefined]);
  }
});

test("image rejection retries with text only within the same model budget", async () => {
  for (const limit of [1, 2]) {
    const { client } = fixture();
    const controller = new EmbodiedAgentController(client, {
      async choose(_, __, ___, context) {
        if (context?.firstPersonPng) throw Error("JEV_REQUEST_REJECTED");
        return decision;
      },
    });
    const report = await controller.run({
      vision: "auto",
      max_actions: 1,
      max_model_calls: limit,
    });
    expect(report).toMatchObject({
      model_calls: limit,
      actions: limit - 1,
      vision_disabled: true,
      vision_requests: 1,
    });
  }
});
test("clear travel discards a speculative frame and a disabled budget skips capture", async () => {
  const { client, seen } = fixture();
  const controller = new EmbodiedAgentController(client, {
    choose: async () => ({ choice: "follow_group", confidence: 1 }),
  });
  expect(
    (await controller.run({ vision: "auto", max_model_calls: 0 }))
      .vision_attempts
  ).toBe(0);
  seen.view.visible.push({ name: "Kai", type: "player", distance: 6, yaw: 0 });
  const result = await controller.run({
    vision: "auto",
    intent: "Follow Kai",
    max_actions: 1,
  });
  expect(result).toMatchObject({
    actions: 1,
    vision_attempts: 1,
    vision_requests: 0,
  });
});

test("the initial glance reaches the provider without a second observation and cannot bypass an action recheck", async () => {
  const { client } = fixture();
  let reads = 0,
    atDecision = -1;
  const direct = client.observe.bind(client);
  client.observe = async (signal) => {
    reads++;
    return direct(signal);
  };
  const controller = new EmbodiedAgentController(client, {
    async choose() {
      atDecision = reads;
      return decision;
    },
  });
  const report = await controller.run({
    vision: "auto",
    intent: "Inspect the ground.",
    max_actions: 1,
  });
  expect(atDecision).toBe(0);
  expect(reads).toBeGreaterThanOrEqual(1);
  expect(report).toMatchObject({
    actions: 1,
    vision_requests: 1,
    perception_polls: 0,
  });
});

test("a slow image is dropped if a later poll sees a changed pitch", async () => {
  const { client, seen } = fixture();
  const pending = Promise.withResolvers<{ frame: Frame; png: string }>();
  client.glance = async () => pending.promise;
  client.observe = async () => {
    pending.resolve({ frame: structuredClone(seen), png });
    await Bun.sleep(1);
    const updated = structuredClone(seen);
    updated.view.pitch = 12;
    return updated;
  };
  let state: unknown;
  const report = await new EmbodiedAgentController(client, {
    async choose(s) {
      state = s;
      return { choice: "request_plan", confidence: 1 };
    },
  }).run({ vision: "auto", max_model_calls: 1 });
  expect(state).toMatchObject({ observed: { view: { pitch: 12 } } });
  expect(report).toMatchObject({
    vision_requests: 0,
    perception_polls: 1,
    model_calls: 1,
  });
});
