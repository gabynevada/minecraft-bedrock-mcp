/** Explicit profiles; heavy/restarting/model-dependent scenarios are never silently counted as core coverage. */
export const bdsSuites = [
  {
    id: "basic",
    path: "tests/bds/e2e.ts",
    profile: "core",
    requires: "pack; optional network-player checks report skips",
  },
  {
    id: "scene",
    path: ".agents/skills/local-test-world/scripts/scene.ts",
    profile: "core",
    requires: "pack",
  },
  {
    id: "scan",
    path: "tests/bds/scan-v2.ts",
    profile: "core",
    requires: "standard scene",
  },
  {
    id: "catalog",
    path: "tests/bds/tool-consolidation.ts",
    profile: "core",
    requires: "pack",
  },
  {
    id: "blocks",
    path: "tests/bds/tool-contract-blocks.ts",
    profile: "core",
    requires: "pack",
  },
  {
    id: "resources",
    path: "tests/bds/tool-contract-resources.ts",
    profile: "core",
    requires: "pack",
  },
  {
    id: "construction",
    path: "tests/bds/construction-contract.ts",
    profile: "core",
    requires: "pack",
  },
  {
    id: "named-players",
    path: "tests/bds/agent-player.ts",
    profile: "agents",
    requires: "manual agent mode",
  },
  {
    id: "access",
    path: "tests/bds/agent-access.ts",
    profile: "agents",
    requires: "manual mode and docs/INTEGRATION-TESTING.md test credentials",
  },
  {
    id: "camera",
    path: "tests/bds/tool-contract-camera.ts",
    profile: "agents",
    requires: "manual agent mode",
  },
  {
    id: "adapters",
    path: "tests/bds/adapter-contract.ts",
    profile: "agents",
    requires:
      "manual agent mode; space-containing player names reported unsupported by managed-agent schema",
  },
  {
    id: "modern-recovery",
    path: "tests/bds/mcp-modern.ts",
    profile: "recovery",
    requires:
      "host Docker access, manual mode, docs/INTEGRATION-TESTING.md test credentials",
  },
  {
    id: "jobs-recovery",
    path: "tests/bds/jobs.ts",
    profile: "recovery",
    requires:
      "host Docker access, manual mode, docs/INTEGRATION-TESTING.md test credentials",
  },
  ...(["region", "concurrent", "shared"] as const).map((name) => ({
    id: "performance-" + name,
    path: "tests/bds/" + name + "-performance.ts",
    profile: "performance" as const,
    requires: "isolated flat scene, host Docker access and cgroup v2",
  })),
  {
    id: "goals",
    path: "tests/bds/agent-goals.ts",
    profile: "goals",
    requires: "manual mode; consult fixture for model configuration",
  },
] as const;
