/**
 * Writes down what the tests of the embodied agent do with its controller, so that `embodied.ts` can
 * do the same in both languages:
 *
 *     EMBODIED_RECORD=file bun test --preload ./parity/record-embodied.ts tests/embodied-intent.test.ts
 */
import { afterAll, mock } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { EmbodiedAgentController } from "../../../src/controller/embodied/controller.js";
import { SelfDefense } from "../../../src/controller/embodied/defense.js";
import { Role } from "../../../src/controller/embodied/role.js";
import type {
  Command,
  Frame,
} from "../../../src/controller/embodied/transport.js";
import { EmbodiedAgentTool } from "../../../src/tools/core/embodied-agent.js";
import type { Beat, RunScript } from "./embodied-originals.js";

type Json = Record<string, unknown>;
type Any = (this: unknown, ...args: unknown[]) => unknown;

const file = process.env["EMBODIED_RECORD"]!;
const seen = new Set<string>();
function write(op: string, ...args: unknown[]): void {
  const line = JSON.stringify([
    op,
    args.map((a) => (typeof a === "string" ? a : (JSON.stringify(a) ?? ""))),
  ]);
  if (seen.has(line)) return;
  seen.add(line);
  appendFileSync(file, `${line}\n`);
}
/** A frame as `observe` answers it. */
const raw = ({ view, inventory }: Frame): Json =>
  structuredClone({ ...view, inventory });

// ── The choices ────────────────────────────────────────────────────────────

const skills = join(
  import.meta.dir,
  "../../../src/controller/embodied/skills.ts"
);
const original = { ...((await import(skills)) as Record<string, unknown>) };
void mock.module(skills, () => ({
  ...original,
  choices: (...args: unknown[]) => {
    const [plan, frame, p, memory, now, room] = args as [
      unknown,
      Frame,
      { failures: Map<string, number>; checkedSides: Set<string> },
      unknown,
      number,
      boolean | undefined,
    ];
    write(
      "C",
      plan,
      raw(frame),
      {
        ...p,
        failures: [...p.failures],
        checkedSides: [...p.checkedSides],
      },
      memory,
      `${now}`,
      `${room ?? true}`
    );
    return (original["choices"] as Any)(...args);
  },
}));

// ── What keeps a state ─────────────────────────────────────────────────────

const stories = new Map<object, { op: string; first: string; beats: Beat[] }>();
/** Notes each call of a method. */
function follow(
  type: { prototype: object },
  op: string,
  first: (self: unknown) => string,
  beats: Record<string, (args: unknown[]) => Beat>
): void {
  const methods = type.prototype as Record<string, Any>;
  for (const [name, beat] of Object.entries(beats)) {
    const real = methods[name]!;
    methods[name] = function (this: unknown, ...args) {
      const self = this as object;
      const story = stories.get(self) ?? { op, first: first(this), beats: [] };
      stories.set(self, story);
      story.beats.push(structuredClone(beat(args)));
      return real.apply(this, args);
    };
  }
}
const view = (frame: unknown) => raw(frame as Frame);
follow(
  SelfDefense,
  "D",
  (self) => `${(self as { proactive: boolean }).proactive}`,
  {
    observe: ([f]) => ({ do: "observe", view: view(f) }),
    next: ([f, , ready, room]) => ({
      do: "next",
      view: view(f),
      ...(ready === undefined ? {} : { ready: ready as boolean }),
      ...(room === undefined ? {} : { room: room as boolean }),
    }),
    recheckReach: ([f]) => ({ do: "recheck", view: view(f) }),
    awaitingLanding: ([f]) => ({ do: "landing", view: view(f) }),
    completed: ([skill, command]) => ({
      do: "completed",
      skill: skill as string,
      ...(command ? { command: command as Command } : {}),
    }),
    failed: ([skill]) => ({ do: "failed", skill: skill as string }),
  }
);
follow(Role, "R", (self) => JSON.stringify((self as { plan: unknown }).plan), {
  observe: ([f]) => ({ do: "observe", view: view(f) }),
  changed: ([a, b]) => ({ do: "changed", before: view(a), after: view(b) }),
  select: ([skill, f, now, passage]) => ({
    do: "select",
    skill: skill as string,
    view: view(f),
    now: now as number,
    passage: !!passage,
  }),
  performed: ([local, skill, success]) => ({
    do: "performed",
    local: local as boolean,
    skill: skill as string,
    success: success as boolean,
  }),
  next: ([f, p, given, now]) => ({
    do: "next",
    view: view(f),
    social: (p as { social: never }).social,
    given: given as never,
    now: now as number,
  }),
});
afterAll(() => {
  for (const { op, first, beats } of stories.values()) write(op, first, beats);
  stories.clear();
});

// ── Whole runs ─────────────────────────────────────────────────────────────

interface Parts {
  client: {
    observe: (s: AbortSignal) => Promise<Frame>;
    act: (
      c: Command,
      note?: (f: Frame, after?: number) => void
    ) => Promise<string>;
    glance?: (s: AbortSignal) => Promise<{ frame: Frame; png?: string }>;
  };
  provider: { choose: (...args: unknown[]) => Promise<Json> };
  store?: { load: () => Promise<unknown> };
}
const controller = EmbodiedAgentController.prototype as unknown as {
  run: (input: Json, ...more: unknown[]) => Promise<unknown>;
};
const run = controller.run;
controller.run = async function (input, ...more) {
  const parts = this as unknown as Parts;
  const { client, provider, store } = parts;
  const script: NonNullable<RunScript["script"]> = {
    looks: [],
    acts: [],
    answers: [],
  };
  let memory: string | undefined;
  parts.client = {
    observe: async (signal) => {
      const frame = await client.observe(signal);
      script.looks.push(raw(frame));
      return frame;
    },
    act: async (command, note) => {
      const data: Json = {};
      try {
        const result = await client.act(
          command,
          note &&
            ((frame, after) => {
              data["observation"] = raw(frame);
              if (after !== undefined) data["observation_after_ms"] = after;
              note(frame, after);
            })
        );
        script.acts.push(
          result === "completed" || result === "failed"
            ? { success: true, data: { ...data, action: { state: result } } }
            : { success: false, message: result }
        );
        return result;
      } catch (error) {
        script.acts.push(
          (error as Error).message === "CHARACTER_NOT_ALIVE"
            ? { success: false, message: "DEAD" }
            : { success: false, outcome: "unknown" }
        );
        throw error;
      }
    },
    ...(client.glance
      ? {
          glance: async (signal: AbortSignal) => {
            const glance = await client.glance!(signal);
            script.looks.push(raw(glance.frame));
            return glance;
          },
        }
      : {}),
  };
  parts.provider = {
    ...provider,
    choose: async (...args) => {
      try {
        const answer = await provider.choose(...args);
        script.answers.push({ ...answer });
        return answer;
      } catch (error) {
        script.answers.push({ refusal: (error as Error).message });
        throw error;
      }
    },
  };
  if (store)
    parts.store = Object.assign(Object.create(store) as typeof store, {
      load: async () => {
        const loaded = await store.load();
        memory = JSON.stringify(loaded);
        return loaded;
      },
    });
  try {
    return await run.call(this, input, ...more);
  } finally {
    if (script.looks.length > 0)
      write("W", {
        seed: 1,
        scene: "wilds",
        plan: input,
        ...(memory === undefined ? {} : { file: memory }),
        hasStore: store !== undefined,
        canGlance: client.glance !== undefined,
        calls: [],
        look: [20, 60],
        think: [60, 300],
        spoils: 0,
        refuses: 0,
        script,
      } satisfies RunScript);
  }
};

// ── The tool ───────────────────────────────────────────────────────────────

const tool = EmbodiedAgentTool.prototype as unknown as Record<string, Any>;
const execute = tool["execute"]!;
tool["execute"] = function (input) {
  write("Q", input);
  return execute.call(this, input);
};
