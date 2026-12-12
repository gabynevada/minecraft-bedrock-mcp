/** Durable agent records and transient state restored after a script restart. */
import type { Vector3 } from "@minecraft/server";
import type {
  PlayerSkinData,
  SimulatedPlayer,
} from "@minecraft/server-gametest";
import type { startEscort } from "./agent-escort.js";
import type {
  AgentAction,
  AgentInput,
  AgentProfile,
  AgentAppearance,
} from "./agent-protocol.js";
import type { SavedEquipment } from "./agent-appearance.js";

export const registryPrefix = "mcp_agents:";

interface Running {
  result: AgentAction;
  start: number;
  end: number;
  check: () => boolean;
  lastPosition: Vector3;
  progressTick: number;
  firstPerson?: boolean;
  cleanup?: () => void;
  cancelUse?: () => void;
}
export interface Managed {
  playerBound?: boolean;
  escort?: ReturnType<typeof startEscort>;
  lastNavigation?: import("./agent-protocol.js").NavigationView;
  identity: string;
  owner: string;
  principal?: string;
  profile: AgentProfile;
  player?: SimulatedPlayer;
  renewed: number;
  released: number | null;
  history: Map<string, { signature: string; result: AgentAction }>;
  seen: Set<string>;
  current?: Running;
  last?: AgentAction;
  name: string;
  appearance: AgentAppearance;
  nativeSkin?: PlayerSkinData;
  revision: number;
  equipment?: SavedEquipment;
  /** Live gear snapshot so a server restart does not lose it. */
  checkpoint?: SavedEquipment;
  checkpointKey?: string;
  equipmentState:
    | "none"
    | "saved"
    | "live"
    | "transferring"
    | "recovery_required";
  queue: AgentInput[];
  createId?: string;
  createSignature?: string;
  loadError?: string;
  batch?: {
    result: AgentAction;
    steps: AgentInput[];
    index: number;
    results: AgentAction[];
  };
}
export interface RemovedAgent {
  version: 1;
  removed: true;
  identity: string;
  name: string;
  createId?: string;
  createSignature?: string;
  removeId: string;
  removeSignature: string;
}
export function serializeAgent(m: Managed): string {
  const value = JSON.stringify({
    version: 1,
    identity: m.identity,
    principal: m.principal,
    name: m.name,
    profile: m.profile,
    appearance: m.appearance,
    nativeSkin: m.nativeSkin,
    revision: m.revision,
    equipment: m.equipment,
    equipmentState: m.equipmentState,
    checkpoint: m.checkpoint,
    createId: m.createId,
    createSignature: m.createSignature,
    receipts: [...m.history.entries()]
      .filter(
        ([, v]) =>
          ["create", "join", "leave", "rename", "appearance"].includes(
            v.result.action
          ) && ["completed", "failed"].includes(v.result.state)
      )
      .slice(-16),
  });
  if (value.length > 15000) throw new Error("AGENT_RECORD_TOO_LARGE");
  return value;
}
/** Load records into controller-owned maps; module reloads retain no registry state. */
export function loadAgentRecords(
  store: {
    getDynamicPropertyIds(): string[];
    getDynamicProperty(key: string): unknown;
  },
  agents: Map<string, Managed>,
  removedAgents: Map<string, RemovedAgent>
): void {
  for (const key of store
    .getDynamicPropertyIds()
    .filter((k) => k.startsWith(registryPrefix))) {
    const value = store.getDynamicProperty(key);
    if (typeof value !== "string") continue;
    const record = JSON.parse(value);
    if (record.version !== 1)
      throw new Error("UNSUPPORTED_AGENT_RECORD_VERSION");
    if (record.removed) {
      removedAgents.set(record.identity, record);
      continue;
    }
    const m: Managed = {
      ...record,
      owner: "",
      renewed: 0,
      released: Date.now(),
      history: new Map(record.receipts ?? []),
      seen: new Set(
        (record.receipts ?? []).map((entry: [string, unknown]) => entry[0])
      ),
      queue: [],
    };
    if (m.equipmentState === "transferring")
      m.equipmentState = "recovery_required";
    if (m.equipmentState === "live" && m.checkpoint) {
      // Simulated players do not survive a restart, so replaying the last
      // live snapshot cannot duplicate gear. Later changes are lost.
      m.equipment = m.checkpoint;
      m.equipmentState = "saved";
      m.loadError = "Equipment restored from the last live checkpoint";
    } else if (m.equipmentState === "live") {
      m.equipmentState = "none";
      m.loadError =
        "Equipment was not saved before the previous server shutdown";
    }
    m.checkpoint = undefined;
    agents.set(m.identity, m);
  }
}
