import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Canvas, type RGB } from "../../../src/utils/render/canvas.js";

export type Sample = {
  ms: number;
  kind: string;
  health?: number;
  pitch?: number;
  hunger?: number;
  strategy?: string;
  goal?: string;
  skill?: string;
  action?: string;
  result?: string;
  decision?: string;
  latency_ms?: number;
  blocked: number;
  recoveries: number;
  actions: number;
  calls: number;
};

export type Clip = {
  title: string;
  intent: string;
  source: string;
  duration: number;
  events: Sample[];
  pictures: { ms: number; png: Buffer }[];
};

const ink: RGB = [241, 246, 250],
  muted: RGB = [149, 172, 194],
  mint: RGB = [91, 235, 183],
  amber: RGB = [255, 187, 106],
  line: RGB = [45, 63, 81];
const clean = (s: string) => s.replace(/_/g, " ").replace(/[’']/g, "");
const pad = (n: number) => String(n).padStart(2, "0");

function dashboard(clip: Clip, sample: Sample, ms: number, spectator: boolean) {
  const cv = new Canvas(1280, 720, [13, 21, 31]);
  const label = (
    x: number,
    y: number,
    text: string,
    color: RGB = ink,
    size = 2
  ) => cv.text(x, y, clean(text), color, size);
  cv.fillRect(24, 24, 8, 24, mint);
  label(48, 26, clip.title, ink, 3);
  label(740, 30, spectator ? "CLIENT / SPECTATOR" : "SCHEMATIC / POV", muted);
  label(
    1040,
    26,
    pad(Math.floor(ms / 60000)) +
      ":" +
      pad(Math.floor(ms / 1000) % 60) +
      "." +
      Math.floor((ms % 1000) / 100),
    mint,
    3
  );
  if (sample.kind === "end" && sample.result)
    label(330, 30, sample.result.slice(0, 30), amber);
  else if (sample.pitch !== undefined)
    label(450, 30, "PITCH " + Math.round(sample.pitch) + " DEG", mint);
  cv.fillRect(24, 64, 1232, 2, line);
  cv.fillRect(1008, 80, 248, 540, [22, 34, 48]);
  for (const [i, key] of (["health", "hunger"] as const).entries()) {
    const val = sample[key],
      y = 100 + i * 56;
    label(1024, y, key, muted);
    label(1172, y, val === undefined ? "--" : String(Math.round(val)) + "/20");
    for (let j = 0; j < 20; j++)
      cv.fillRect(
        1024 + j * 11,
        y + 24,
        9,
        9,
        j < (val ?? 0) ? (i ? amber : mint) : line
      );
  }
  function row(y: number, key: string, value: string, color: RGB = ink) {
    label(1024, y, key, muted);
    label(1024, y + 24, value.slice(0, 18), color);
  }
  row(220, "Strategy", sample.strategy ?? sample.goal ?? "observe");
  row(282, "Skill", sample.skill ?? "observe");
  row(344, "Action", sample.action ?? "observe", mint);
  row(406, "Decision", sample.decision ?? "waiting");
  label(
    1024,
    456,
    clip.source +
      " / " +
      (sample.latency_ms === undefined ? "--" : sample.latency_ms) +
      " MS",
    amber
  );
  cv.fillRect(1024, 486, 216, 2, line);
  for (const [i, [key, val]] of (
    [
      ["Actions", sample.actions],
      ["Calls", sample.calls],
      ["Blocked", sample.blocked],
      ["Recoveries", sample.recoveries],
    ] as const
  ).entries()) {
    label(1024, 504 + 26 * i, key, muted);
    label(1178, 504 + 26 * i, String(val));
  }
  cv.fillRect(24, 634, 1232, 4, line);
  cv.fillRect(
    24,
    634,
    Math.round((1232 * ms) / Math.max(1, clip.duration)),
    4,
    mint
  );
  label(24, 654, "Intent", mint);
  const text = clean(clip.intent);
  const split =
    text.length > 92 ? Math.max(1, text.lastIndexOf(" ", 92)) : text.length;
  label(134, 654, text.slice(0, Math.min(split, 92)));
  label(134, 680, text.slice(split).trim().slice(0, 92), muted);
  return cv.toPng();
}

// Camera frames use their actual capture times. Hold the previous image
// across a slow read instead of speeding up the test or inventing motion.
export async function encodeClip(
  dir: string,
  clip: Clip,
  spectatorOffset?: number
) {
  const scratch = join(dir, "render");
  await mkdir(scratch);
  try {
    const spectator = spectatorOffset !== undefined;
    if (!spectator && !clip.pictures.length)
      throw Error("No first-person images were captured");
    const count = Math.ceil(clip.duration / 200) + 5;
    let event = 0,
      picture = 0;
    const list: string[] = [];
    if (!spectator)
      for (const [i, p] of clip.pictures.entries())
        await writeFile(join(scratch, "view" + i + ".png"), p.png);
    for (let i = 0; i < count; i++) {
      const ms = Math.min(i * 200, clip.duration);
      while (clip.events[event + 1] && clip.events[event + 1]!.ms <= ms)
        event++;
      while (clip.pictures[picture + 1] && clip.pictures[picture + 1]!.ms <= ms)
        picture++;
      list.push("file view" + picture + ".png", "duration 0.2");
      await writeFile(
        join(scratch, "hud" + i + ".png"),
        dashboard(clip, clip.events[event]!, ms, spectator)
      );
    }
    if (!spectator)
      await writeFile(join(scratch, "images.txt"), list.join("\n") + "\n");
    const fps = spectator ? 30 : 10;
    const view = spectator
      ? "scale=960:540:force_original_aspect_ratio=decrease,pad=960:540:(ow-iw)/2:(oh-ih)/2"
      : "crop=iw:iw*9/16:0:ih-oh,scale=960:540:flags=neighbor";
    const process = Bun.spawn(
      [
        "ffmpeg",
        "-nostdin",
        "-loglevel",
        "error",
        "-framerate",
        "5",
        "-i",
        "hud%d.png",
        ...(spectator
          ? ["-ss", String(spectatorOffset / 1000), "-i", "../client.mkv"]
          : ["-f", "concat", "-safe", "1", "-i", "images.txt"]),
        "-filter_complex",
        "[0:v]fps=" +
          fps +
          "[hud];[1:v]" +
          view +
          ",setsar=1[view];[hud][view]overlay=24:80:eof_action=repeat",
        "-an",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "17",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "video.mp4",
      ],
      { cwd: scratch, stdout: "ignore", stderr: "inherit" }
    );
    if ((await process.exited) !== 0)
      throw Error("FFmpeg could not encode the test recording");
    await rename(
      join(scratch, "video.mp4"),
      join(dir, spectator ? "spectator.mp4" : "pov.mp4")
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Every clip has the same video format. Join them without recompressing.
export async function joinClips(
  root: string,
  names: string[],
  spectator: boolean
) {
  if (!names.length || !names.every((name) => /^[a-z0-9-]+$/.test(name)))
    throw Error("Invalid test clips");
  for (const file of spectator ? ["pov.mp4", "spectator.mp4"] : ["pov.mp4"]) {
    const list = join(root, "clips.txt");
    try {
      await writeFile(
        list,
        names.map((name) => "file " + name + "/" + file + "\n").join("")
      );
      const proc = Bun.spawn(
        [
          "ffmpeg",
          "-nostdin",
          "-loglevel",
          "error",
          "-f",
          "concat",
          "-safe",
          "1",
          "-i",
          "clips.txt",
          "-c",
          "copy",
          "-movflags",
          "+faststart",
          file,
        ],
        { cwd: root, stderr: "inherit", stdout: "ignore" }
      );
      if ((await proc.exited) !== 0)
        throw Error("Could not assemble the test recording");
      console.log("Video", join(root, file));
    } finally {
      await rm(list, { force: true });
    }
  }
}
