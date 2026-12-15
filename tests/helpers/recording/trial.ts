import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { EmbodiedAgentController } from "../../../src/controller/embodied/controller.js";
import type { PlayerTransport } from "../../../src/controller/embodied/transport.js";
import { usablePicture } from "../../../src/controller/embodied/vision.js";
import type { DecisionProvider } from "../../../src/controller/jev.js";
import { startSpectator, type Camera } from "./spectator.js";
import { encodeClip, type Clip, type Sample } from "./video.js";

type Settings = {
  root: string;
  glance: NonNullable<PlayerTransport["glance"]>;
  live: boolean;
  spectator?: {
    camera: Camera;
    position: Parameters<typeof startSpectator>[2];
  };
};

export async function recordingDirectory() {
  if (!Bun.which("ffmpeg"))
    throw Error("Recording requires FFmpeg with libx264");
  const parent = resolve(".local/recordings");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(parent, "test-"));
  console.log("Test recordings", root);
  return root;
}

// Instrument only the harness. Neither spectator data nor the recording
// camera enters a controller observation, a decision or a memory journal.
export function trial(
  settings: Settings | undefined,
  title: string,
  client: PlayerTransport,
  provider: DecisionProvider
) {
  if (!settings) return new EmbodiedAgentController(client, provider);
  if (!/^[a-z0-9-]+$/.test(title)) throw Error("Invalid recording name");
  const dir = join(settings.root, title);
  const glance = settings.glance;
  return {
    async run(plan: { intent: string; [key: string]: unknown }) {
      await mkdir(dir, { mode: 0o700 });
      const clip: Clip = {
        title,
        intent: plan.intent,
        source: settings.live ? "JEV" : "SCRIPT",
        duration: 0,
        events: [],
        pictures: [],
      };
      let start = performance.now(),
        dropped = 0;
      const elapsed = () => Math.round(performance.now() - start);
      let state: Sample = {
        ms: 0,
        kind: "start",
        calls: 0,
        actions: 0,
        blocked: 0,
        recoveries: 0,
      };
      let closed = false;
      function log(kind: string, update: Partial<Sample> = {}) {
        if (closed) return;
        const p = controller.progress;
        state = {
          ...state,
          ms: kind === "end" ? clip.duration : elapsed(),
          kind,
          ...(p && {
            actions: p.actions,
            calls: p.model_calls,
            blocked: p.blocked_moves,
            recoveries: p.role?.recoveries ?? 0,
            ...(p.role && { strategy: p.role.strategy }),
            ...(p.current_goal && { goal: p.current_goal }),
            ...(p.last_skill && { skill: p.last_skill }),
          }),
          ...update,
        };
        clip.events.push(state);
      }
      const controller = new EmbodiedAgentController(
        {
          observe: (signal) => client.observe(signal),
          ...(client.glance && {
            glance: (signal: AbortSignal) => client.glance!(signal),
          }),
          async act(command, receive) {
            const action =
              command.tool === "move"
                ? command.args.gait + " " + command.args.duration_ms + " ms"
                : command.tool === "look"
                  ? "look " +
                    Math.round(command.args.yaw) +
                    " / " +
                    Math.round(command.args.pitch)
                  : command.tool;
            log("action", { action, result: "pending" });
            try {
              const result = await client.act(command, receive);
              log("receipt", { result });
              return result;
            } catch (error) {
              log("receipt", { result: "unknown" });
              throw error;
            }
          },
        },
        {
          reportsDispatch: provider.reportsDispatch ?? false,
          async choose(input, choices, signal, context) {
            const at = elapsed();
            log("deciding", { decision: "pending" });
            try {
              const answer = await provider.choose(
                input,
                choices,
                signal,
                context
              );
              log("decision", {
                decision: signal.aborted ? "discarded" : answer.choice,
                latency_ms: elapsed() - at,
              });
              return answer;
            } catch (error) {
              log("decision", {
                decision: signal.aborted ? "cancelled" : "failed",
                latency_ms: elapsed() - at,
              });
              throw error;
            }
          },
        }
      );
      const stop = new AbortController();
      async function capture() {
        try {
          const { frame, png } = await glance(
            AbortSignal.any([stop.signal, AbortSignal.timeout(1500)])
          );
          if (stop.signal.aborted) return;
          if (!png || !usablePicture(png)) {
            log("missing_frame");
            dropped++;
            return;
          }
          const { health, hunger } = frame.view;
          log("picture", {
            pitch: frame.view.pitch,
            ...(health !== undefined && { health }),
            ...(hunger !== undefined && { hunger }),
          });
          clip.pictures.push({
            ms: state.ms,
            png: Buffer.from(png, "base64"),
          });
        } catch {
          if (!stop.signal.aborted) {
            log("unavailable");
            dropped++;
          }
        }
      }
      const spectator =
        settings.spectator &&
        (await startSpectator(
          dir,
          settings.spectator.camera,
          settings.spectator.position
        ));
      let sampling: Promise<void> | undefined;
      let report: Awaited<ReturnType<typeof controller.run>> | undefined;
      try {
        await capture();
        start = performance.now();
        if (clip.pictures[0]) clip.pictures[0].ms = 0;
        clip.events.length = 0;
        log("start");
        sampling = (async () => {
          while (!stop.signal.aborted && clip.pictures.length < 600) {
            const due = elapsed() + 200;
            await capture();
            await sleep(Math.max(0, due - elapsed()), undefined, {
              signal: stop.signal,
            }).catch(() => {});
          }
        })();
        report = await controller.run(plan);
        return report;
      } finally {
        await finalize().catch((error: unknown) => {
          if (report) throw error;
          console.error(
            "Recording failed while handling a controller error",
            error
          );
        });
      }
      async function finalize() {
        clip.duration = elapsed();
        log("end", {
          result: report?.reason ?? "error",
          actions: report?.actions ?? state.actions,
          calls: report?.model_calls ?? state.calls,
          blocked: report?.blocked_moves ?? state.blocked,
          recoveries: report?.role?.recoveries ?? state.recoveries,
        });
        closed = true;
        stop.abort();
        const file = join(dir, "client.mkv");
        const stopped = spectator?.finish().catch((error: unknown) => error);
        try {
          await sampling;
          await writeFile(
            join(dir, "events.jsonl"),
            clip.events.map((e) => JSON.stringify(e) + "\n").join("")
          );
          await writeFile(
            join(dir, "report.json"),
            JSON.stringify(
              {
                test: title,
                intent: plan.intent,
                provider: clip.source,
                duration_ms: clip.duration,
                frames: clip.pictures.length,
                dropped,
                report,
              },
              null,
              2
            ) + "\n"
          );
          await encodeClip(dir, clip);
          const captureError = await stopped;
          if (captureError) throw captureError;
          if (spectator)
            await encodeClip(dir, clip, Math.max(0, start - spectator.start));
        } finally {
          await stopped;
          if (spectator) await rm(file, { force: true });
        }
      }
    },
  };
}
