import type { AgentService } from "../agent/service.js";
import type { GoalService } from "../controller/goals.js";
import type { JobService } from "../jobs/service.js";
import type { ToolCallResult } from "../types.js";
import type { World } from "../types/minecraft.js";
import type { BaseTool } from "./base/tool.js";
import { AgentGoalTool } from "./core/agent-goal.js";
import {
  EmbodiedAgentTool,
  type EmbodiedSupervisor,
} from "./core/embodied-agent.js";
import { JobsTool } from "./core/jobs.js";
import { ObserveTool } from "./core/observe.js";
import { playerTools } from "./core/player-mode.js";
import { AgentTool } from "./core/agent.js";
import { BuildShapeTool } from "./advanced/building/build-shape.js";
import { ExecuteCommandTool } from "./core/execute-command.js";
import { WorldTool } from "./core/world.js";
import { PlayerTool } from "./core/player.js";
import { BlocksTool } from "./core/blocks.js";
import { SystemTool } from "./core/system.js";
import { CameraTool } from "./core/camera.js";
import { SequenceTool } from "./core/sequence.js";
import { BatchTool } from "./core/batch.js";
import { SchematicTool } from "./core/schematic.js";
import { ScanTool } from "./core/scan.js";
import { LookTool } from "./core/look.js";
import { MinecraftWikiTool } from "./core/minecraft-wiki.js";
import { EffectsTool } from "./core/effects.js";
import { EntitiesTool } from "./core/entities.js";
import { BlockQueryTool } from "./core/block-query.js";
import { BiomeTool } from "./core/biome.js";
import { SoundsTool } from "./core/sounds.js";
import { PersistentDataTool } from "./core/persistent-data.js";

interface GameplayDependencies {
  agents: Pick<
    AgentService,
    "execute" | "observe" | "selfState" | "visibleEntities"
  >;
  goals: Pick<GoalService, "execute">;
  jobs: Pick<JobService, "execute">;
}
interface ToolDependencies extends GameplayDependencies {
  agents: GameplayDependencies["agents"] & Pick<AgentService, "self">;
  embodied: EmbodiedSupervisor;
  jobs: Pick<JobService, "execute" | "commands">;
  command: (command: string) => Promise<ToolCallResult>;
}
export interface ToolCatalog {
  forRole(role: "admin" | "agent" | "player"): readonly BaseTool[];
  setWorld(world: World | null): void;
  dispose(): void;
}

function gameplayTools({
  agents,
  goals,
  jobs,
}: GameplayDependencies): BaseTool[] {
  return [
    new AgentTool(agents, true),
    new AgentGoalTool(goals),
    new ObserveTool(agents),
    new JobsTool(jobs, true),
  ];
}

function adminTools({
  agents,
  embodied,
  goals,
  jobs,
  command,
}: ToolDependencies): BaseTool[] {
  const player = new PlayerTool();
  player.setSelfResolver((selector) => agents.self(selector));
  const look = new LookTool();
  look.setSelfResolver((selector) => agents.selfState(selector));
  const sequence = new SequenceTool();
  const tools: BaseTool[] = [
    new AgentTool(agents),
    new AgentGoalTool(goals),
    new JobsTool(jobs),
    new ExecuteCommandTool(),
    new WorldTool(),
    player,
    new BlocksTool(),
    new SystemTool(),
    new CameraTool(),
    sequence,
    new BatchTool(),
    new SchematicTool(),
    new ScanTool(),
    look,
    new MinecraftWikiTool(),
    new EffectsTool(),
    new EntitiesTool(),
    new BlockQueryTool(),
    new BiomeTool(),
    new SoundsTool(),
    new PersistentDataTool(),
    new BuildShapeTool(),
  ];
  const batch = jobs.commands.bind(jobs);
  for (const tool of tools) {
    tool.setCommandExecutor(command);
    tool.setBatchExecutor(batch);
  }
  sequence.setToolRegistry(new Map(tools.map((tool) => [tool.name, tool])));
  // Starting a paid autonomous run must be an explicit administrative call.
  // Keep the supervisor out of sequences and omit command/batch executors.
  tools.push(new EmbodiedAgentTool(embodied));
  return tools;
}

/** Build once per bridge. Role-specific instances own their discovery schemas.
 * Only the administrative factory receives command and batch executors. */
export function createToolCatalog(dependencies: ToolDependencies): ToolCatalog {
  const { agents, goals, jobs } = dependencies;
  const catalogs = {
    admin: adminTools(dependencies),
    player: playerTools(agents),
    agent: gameplayTools({
      agents: {
        execute: agents.execute.bind(agents),
        observe: agents.observe.bind(agents),
        selfState: agents.selfState.bind(agents),
        visibleEntities: agents.visibleEntities.bind(agents),
      },
      goals: { execute: goals.execute.bind(goals) },
      jobs: { execute: jobs.execute.bind(jobs) },
    }),
  };
  for (const tools of Object.values(catalogs)) {
    if (new Set(tools.map((t) => t.name)).size !== tools.length)
      throw new Error("Duplicate tool registration");
    Object.freeze(tools);
  }
  const all = Object.values(catalogs).flat();
  let disposed = false;
  return {
    forRole: (role) => catalogs[role],
    setWorld(world) {
      if (!disposed) for (const tool of all) tool.setWorld(world);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const tool of all) {
        tool.setWorld(null);
        tool.dispose?.();
      }
    },
  };
}
