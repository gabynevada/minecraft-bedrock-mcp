import { expect, test } from "bun:test";
import { dirname, resolve, relative } from "node:path";
import { readFileSync } from "node:fs";
import { createToolCatalog } from "../src/tools/catalog.js";
import { AgentService } from "../src/agent/service.js";
import { GoalService } from "../src/controller/goals.js";
import { JobService } from "../src/jobs/service.js";
import { PackBridge } from "../src/transport/pack-bridge.js";

const root = resolve(import.meta.dir, "..");
const scanner = new Bun.Transpiler({ loader: "ts" });
function imports(file: string) {
  return scanner
    .scanImports(readFileSync(resolve(root, file), "utf8"))
    .map(({ path }) =>
      path.startsWith(".")
        ? relative(
            root,
            resolve(root, dirname(file), path.replace(/\.js$/, ".ts"))
          ).replace(/\\/g, "/")
        : path
    );
}

for (const tree of ["src", "behavior-pack/src"]) {
  test(tree + " runtime imports stay acyclic", () => {
    const files = new Set(
      [...new Bun.Glob(tree + "/**/*.ts").scanSync({ cwd: root })].map((file) =>
        file.replace(/\\/g, "/")
      )
    );
    expect(files.size).toBeGreaterThan(0);
    const done = new Set<string>();
    const path: string[] = [];
    function visit(file: string) {
      if (done.has(file)) return;
      if (path.includes(file))
        throw new Error([...path.slice(path.indexOf(file)), file].join(" -> "));
      path.push(file);
      for (const dependency of imports(file)) {
        if (files.has(dependency)) visit(dependency);
        else if (dependency.endsWith(".ts"))
          throw new Error(
            file + " imports outside its source tree: " + dependency
          );
      }
      path.pop();
      done.add(file);
    }
    for (const file of files) visit(file);
  });
}

test("generated pack sources depend only on other shared runtime modules", () => {
  const files = new Set<string>();
  for (const name of new Bun.Glob("behavior-pack/src/*.ts").scanSync({
    cwd: root,
  })) {
    const header = readFileSync(resolve(root, name), "utf8").split("\n", 1)[0]!;
    const source = header.match(/^\/\/ Generated from (src\/\S+\.ts) by /)?.[1];
    if (source) files.add(source);
  }
  expect(files.has("src/jobs/engine.ts")).toBe(true);
  expect(files.has("src/transport/task-protocol.ts")).toBe(true);
  for (const file of files)
    for (const dep of imports(file))
      expect(
        files.has(dep),
        file + " must stay pack-compatible, found " + dep
      ).toBe(true);
});
test("production clients do not load the MCP server, bridge or result storage", () => {
  const visited = new Set<string>();
  function visit(file: string) {
    if (visited.has(file)) return;
    visited.add(file);
    for (const dep of imports(file)) {
      expect(dep).not.toBe("@modelcontextprotocol/server");
      if (!dep.startsWith("src/")) continue;
      expect(dep).toMatch(
        /^src\/(client\/|contracts\/|jobs\/protocol\.ts$|version\.ts$)/
      );
      visit(dep);
    }
  }
  for (const file of new Bun.Glob("src/client/**/*.ts").scanSync({ cwd: root }))
    visit(file.replace(/\\/g, "/"));
  expect(visited.has("src/contracts/tool-result.ts")).toBe(true);
});

test("production factories isolate role schemas, bind both executors and dispose once", async () => {
  const bridge = new PackBridge(0);
  const agents = new AgentService(bridge, {});
  const goals = new GoalService(agents, {});
  const jobs = new JobService(bridge, agents);
  const commands: string[] = [];
  const batches: string[][] = [];
  jobs.commands = async (page) => {
    batches.push(page);
    return { success: true, data: { succeeded: page.length } };
  };
  const catalog = createToolCatalog({
    agents,
    goals,
    jobs,
    embodied: { execute: async () => ({ success: true }) },
    command: async (command) => {
      commands.push(command);
      return { success: true };
    },
  });
  try {
    const admin = catalog.forRole("admin"),
      gameplay = catalog.forRole("agent");
    expect(gameplay.map((t) => t.name)).toEqual([
      "agent",
      "agent_goal",
      "observe",
      "jobs",
    ]);
    expect(admin.map((t) => t.name)).toEqual([
      "agent",
      "agent_goal",
      "jobs",
      "execute_command",
      "world",
      "player",
      "blocks",
      "system",
      "camera",
      "sequence",
      "batch",
      "schematic",
      "scan",
      "look",
      "minecraft_wiki",
      "effects",
      "entities",
      "block_query",
      "biome",
      "sounds",
      "persistent_data",
      "build_shape",
      "embodied_agent",
    ]);
    for (const tool of gameplay) {
      expect(admin).not.toContain(tool);
      expect(tool["commandExecutor"]).toBeUndefined();
      expect(tool["batchExecutor"]).toBeUndefined();
    }
    for (const name of ["agent", "jobs"]) {
      expect(admin.find((t) => t.name === name)!.nativeInputSchema).not.toBe(
        gameplay.find((t) => t.name === name)!.nativeInputSchema
      );
    }
    catalog.setWorld(bridge.world);
    for (const tool of [...admin, ...gameplay])
      expect(tool["world"]).toBe(bridge.world);
    const sequence = admin.find((t) => t.name === "sequence")!;
    const rejected = await sequence.execute({
      steps: [
        { tool: "execute_command", arguments: { command: "say forbidden" } },
        { tool: "embodied_agent", arguments: { action: "list" } },
      ],
    });
    expect(rejected.success).toBe(false);
    expect(rejected.message).toContain("not found in registry");
    expect(commands).toEqual([]);
    const result = await sequence.execute({
      steps: [
        {
          tool: "execute_command",
          arguments: { command: "time query daytime" },
        },
        {
          tool: "batch",
          arguments: { commands: ["say hello", "say goodbye"] },
        },
      ],
    });
    expect(result.success).toBe(true);
    expect(commands).toEqual(["time query daytime"]);
    expect(batches).toEqual([["say hello", "say goodbye"]]);
    const disposed: string[] = [];
    for (const tool of admin)
      if (tool.dispose) {
        const release = tool.dispose.bind(tool);
        tool.dispose = () => {
          disposed.push(tool.name);
          release();
        };
      }
    catalog.dispose();
    catalog.dispose();
    catalog.setWorld(bridge.world);
    expect(disposed.sort()).toEqual(["camera", "scan"]);
    for (const tool of [...admin, ...gameplay])
      expect(tool["world"]).toBeNull();
  } finally {
    catalog.dispose();
    await goals.stop();
    await agents.stop();
    bridge.stop();
  }
});
