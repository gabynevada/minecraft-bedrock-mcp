import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Canvas } from "../src/utils/render/canvas.js";
import type { Frame } from "../src/controller/embodied/transport.js";
import { trial } from "./helpers/recording/trial.js";
import { startSpectator, followCamera } from "./helpers/recording/spectator.js";
import { encodeClip, type Clip } from "./helpers/recording/video.js";

const media = test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"));
const roots: string[] = [];
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "recording-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
function checkVideo(file: string) {
  const probe = Bun.spawnSync([
    "ffprobe",
    "-v",
    "error",
    "-show_entries",
    "stream=codec_name,width,height,duration",
    "-of",
    "json",
    file,
  ]);
  expect(probe.exitCode).toBe(0);
  const { streams } = JSON.parse(probe.stdout.toString());
  expect(streams).toHaveLength(1);
  expect(streams[0]).toMatchObject({
    codec_name: "h264",
    width: 1280,
    height: 720,
  });
  return Number(streams[0].duration);
}

const frame: Frame = {
  view: {
    name: "Pip",
    pitch: 0,
    health: 20,
    hunger: 19,
    action: null,
    lifecycle: "alive",
    visible: [],
    events: [],
    cursor: 0,
    blocks: [],
    crosshair: null,
    crosshair_entity: null,
  },
  inventory: { selected_slot: 0, slots: [] },
};
const intent = "Watch the entrance.";
const image = Buffer.from(
  new Canvas(576, 354, [34, 120, 206]).toPng()
).toString("base64");

media(
  "POV capture tolerates missing frames, leaves model input alone and omits chat and image data from logs",
  async () => {
    const root = await directory();
    let captured = 0;
    const result = await trial(
      {
        root,
        live: false,
        async glance() {
          if (++captured === 2) throw Error("test dropped frame");
          return { frame, png: image };
        },
      },
      "case",
      {
        observe: async () => structuredClone(frame),
        act: async () => {
          await Bun.sleep(240);
          return "completed";
        },
      },
      {
        async choose(state, _, __, context) {
          expect(JSON.stringify(state)).not.toContain(image);
          expect(context?.firstPersonPng).toBeUndefined();
          return { choice: "listen", confidence: 1 };
        },
      }
    ).run({ intent, max_actions: 1, max_model_calls: 1 });
    expect(result).toMatchObject({
      actions: 1,
      model_calls: 1,
      vision_requests: 0,
    });
    const dir = join(root, "case");
    const report = JSON.parse(await readFile(join(dir, "report.json"), "utf8"));
    expect(report).toMatchObject({ provider: "SCRIPT", dropped: 1 });
    const raw = await readFile(join(dir, "events.jsonl"), "utf8");
    expect(raw).not.toContain(image);
    const events = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events[0]).toMatchObject({ kind: "start", pitch: frame.view.pitch });
    expect(events.map((e) => e.kind)).toContain("decision");
    expect(events.map((e) => e.kind)).toContain("receipt");
    expect(events[events.length - 1]).toMatchObject({
      kind: "end",
      result: "CONTROL_LIMIT",
      calls: 1,
    });
    expect(
      Math.abs(checkVideo(join(dir, "pov.mp4")) - report.duration_ms / 1000 - 1)
    ).toBeLessThan(0.21);
    expect(await readdir(dir)).not.toContain("render");
  },
  15000
);

media(
  "spectator follows a moving player, resets and produces a playable silent client recording",
  async () => {
    const dir = await directory();
    const shots: Record<string, unknown>[] = [];
    let x = 0;
    const capture = await startSpectator(
      dir,
      async (args) => {
        shots.push(args);
      },
      async () => ({ x: ++x, y: -60, z: 12 }),
      ["-re", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30"]
    );
    const start = performance.now();
    await Bun.sleep(520);
    await capture.finish();
    expect(shots[0]).toMatchObject({
      action: "smooth_move",
      look_at_x: 1,
      auto_clear: true,
    });
    expect(shots[1]).toMatchObject({ look_at_x: 2 });
    expect(shots[shots.length - 1]).toEqual({ action: "reset" });
    const clip: Clip = {
      title: "test",
      source: "SCRIPT",
      intent,
      duration: 520,
      pictures: [],
      events: [
        {
          ms: 0,
          kind: "start",
          actions: 0,
          calls: 0,
          blocked: 0,
          recoveries: 0,
        },
      ],
    };
    await encodeClip(dir, clip, start - capture.start);
    expect(checkVideo(join(dir, "spectator.mp4"))).toBeCloseTo(1.6, 1);
  },
  15000
);

test("camera only addresses an explicit named spectator", async () => {
  const mock = {
    async callTool(tool: string, args: Record<string, unknown>) {
      expect(tool).toBe("camera");
      expect(args).toEqual({ action: "reset", player_name: "Observer" });
      return { isError: false };
    },
  };
  expect(() => followCamera(mock, "@a")).toThrow();
  await followCamera(mock, "Observer")({ action: "reset" });
});
