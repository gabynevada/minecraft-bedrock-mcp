import { setTimeout as sleep } from "node:timers/promises";

export type Camera = (args: Record<string, unknown>) => Promise<void>;
export function followCamera(
  admin: {
    callTool(
      name: string,
      args: Record<string, unknown>
    ): Promise<{ isError: boolean; text?: string }>;
  },
  player: string
) {
  if (!/^[\p{L}\p{N} _-]{1,64}$/u.test(player) || !player.trim())
    throw Error("Specify one spectator player name");
  return async (args: Record<string, unknown>) => {
    const response = await admin.callTool("camera", {
      ...args,
      player_name: player,
    });
    if (response.isError)
      throw Error("Spectator camera failed: " + response.text);
  };
}

// Use a dedicated OBS scene. Do not open a desktop, default webcam or
// microphone when a virtual camera isn't present.
export function obsInput() {
  if (process.platform === "darwin")
    return [
      "-f",
      "avfoundation",
      "-framerate",
      "30",
      "-i",
      "OBS Virtual Camera:none",
    ];
  if (process.platform === "win32")
    return ["-f", "dshow", "-i", "video=OBS Virtual Camera"];
  const device = process.env["OBS_VIDEO_DEVICE"];
  if (!device || !/^\/dev\/video\d+$/.test(device))
    throw Error("Set OBS_VIDEO_DEVICE to the OBS loopback device");
  return ["-f", "v4l2", "-i", device];
}

export async function startSpectator(
  dir: string,
  camera: Camera,
  position: () => Promise<{ x: number; y: number; z: number }>,
  input = obsInput()
) {
  const stop = new AbortController();
  // Refresh the pose as Pip walks. Each shot also clears itself if this
  // process disappears before the explicit reset.
  async function track() {
    const { x, y, z } = await position();
    if (stop.signal.aborted) return;
    await camera({
      action: "smooth_move",
      x: x + 4,
      y: y + 3.5,
      z: z - 3,
      look_at_x: x,
      look_at_y: y + 1,
      look_at_z: z,
      duration: 0.4,
      easing: "linear",
      auto_clear: true,
    });
  }
  await track();
  const loop = (async () => {
    while (!stop.signal.aborted) {
      await sleep(200, undefined, { signal: stop.signal }).catch(() => {});
      if (!stop.signal.aborted) await track();
    }
  })();
  const tracking = loop.catch(() => false);
  const reset = async () => {
    stop.abort();
    const ok = await tracking;
    await camera({ action: "reset" });
    if (ok === false) throw Error("Lost spectator camera");
  };
  try {
    const proc = Bun.spawn(
      [
        "ffmpeg",
        "-loglevel",
        "error",
        "-stats_period",
        "0.1",
        "-progress",
        "pipe:1",
        ...input,
        "-an",
        "-vf",
        "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2",
        "-c:v",
        "libx264",
        "-tune",
        "zerolatency",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-t",
        "120",
        "client.mkv",
      ],
      { cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "inherit" }
    );
    const ready = Promise.withResolvers<number>();
    const progress = (async () => {
      const reader = proc.stdout.getReader();
      let rest = "";
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        const lines = (rest + Buffer.from(part.value).toString()).split("\n");
        rest = lines.pop()!;
        for (const line of lines)
          if (line.startsWith("out_time_us=")) {
            const us = Number(line.slice(12));
            if (Number.isFinite(us) && us >= 0)
              ready.resolve(performance.now() - us / 1000);
          }
      }
      ready.reject(Error("No frames from OBS Virtual Camera"));
    })().catch(ready.reject);
    const timeout = setTimeout(
      () => ready.reject(Error("OBS Virtual Camera startup timed out")),
      10000
    );
    try {
      const start = await ready.promise;
      return {
        start,
        async finish() {
          const early = proc.exitCode !== null;
          const kill = setTimeout(() => proc.kill("SIGKILL"), 5000);
          try {
            if (!early) {
              await proc.stdin.write("q");
              await proc.stdin.end();
            }
            if ((await proc.exited) !== 0 || early)
              throw Error("Spectator video capture stopped unexpectedly");
            await progress;
          } finally {
            clearTimeout(kill);
            if (proc.exitCode === null) proc.kill();
            await reset();
          }
        },
      };
    } catch (error) {
      proc.kill("SIGKILL");
      await proc.exited;
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    await reset();
    throw error;
  }
}
