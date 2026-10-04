# Tool contract implementation plan

Implement the audit's recommended first phase while retaining 22 administrator tools and four gameplay tools. Prioritize observable correctness and discoverable contracts. Catalog splits, generic undo, and new gameplay domains remain experiments requiring task evidence.

| Work                    | Implementation                                                                                                                           | Acceptance                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Block edits             | Preserve supported modes and typed states through the bridge/pack; normalize integer bounds and inclusive volume.                        | MCP and real-BDS tests for keep, destroy, hollow, outline, orientation, reversed corners, and invalid plans. |
| Pack boundary           | Configurable bind host; loopback for VMware host networking.                                                                             | Bind configuration tests; ordinary container deployment still connects.                                      |
| Camera                  | Explicit exact targets or deliberate all-player scope; operation ownership, stale timer protection, cancellation.                        | Two-target isolation and replacement/cancellation regression tests.                                          |
| Sequence                | Canonical whole-plan validation; structured argument steps with legacy compatibility; abortable waits; no replay of uncertain mutations. | Invalid later steps cause zero earlier writes; cancellation stops wait-only and retrying sequences.          |
| Input schemas           | Publish the existing runtime contracts for agent, goals, jobs, observation, and persistent data; close required-field gaps.              | MCP discovery and execution agree, including role boundaries and numeric/object persistence.                 |
| Results                 | Typed common envelope, truthful annotations, explicit unknown outcomes, bounded wire results with retained detail retrieval.             | Output validation, auth-scoped retrieval, expiration, byte/image budgets, and retry tests.                   |
| Goal discovery          | Concise tool purpose and essential constraints; full policy help as a resource.                                                          | Help remains accessible and measured discovery cost is reported honestly.                                    |
| Validation and guidance | Explicit BDS suite manifest; targeted game fixtures; correct stale skill recipes and README counts.                                      | Unit/integration checks, real BDS fixtures, compiler output rebuild, formatting, lint, and both typechecks.  |

Implementation uses independent owners for block/pack transport, camera/sequence, and gameplay schemas. Shared registration, result handling, documentation, integration, and final validation stay with the primary agent. No production deployment is part of this change.

Implementation and validation are complete for this first phase. The audit remains a historical baseline; its measurements are not rewritten as if they described the new implementation.

## Implemented scope

- Preserved the 22-tool admin and four-tool gameplay catalogs. Hardened native schemas and canonical contracts for the nine legacy administrator tools; emitted JSON Schema is checked independently against runtime validation.
- Added shared output schemas, conservative annotations, unknown-outcome receipts and authenticated retrieval for oversized results. The 32 KiB limit applies to each JSON envelope, which appears in both text and structured content. Up to four images and 2 MiB of base64 image data are inline. Exact results have a shared 32 MiB/16-entry/five-minute best-effort cache. Explicit image resource reads return a whole image.
- Added runtime block/state resources and paginated block-ID search, goal policy help and bounded tool/action diagnostics. Metadata uses the running engine's registry. No new public tool names were required.
- Fixed native block modes, exact typed state validation, integer bounds, volume limits and affected counts. Real Bedrock exposed successful destroy commands with `successCount:0` and silently ignored unknown state keys; native readback and explicit resolved-state checks now cover both cases.
- Added explicit camera targets, owned timers and cancellation cleanup; conventional sequence arguments, whole-plan preflight and abortable waits/retries. Invalid later steps cannot trigger earlier writes, and uncertain writes cannot be automatically replayed.
- Added the explicit BDS profile manifest, targeted native fixtures, compiled pack output and corrected five project skills. VMware host networking now binds the unauthenticated pack endpoint to loopback; ordinary container networking remains supported.

## Compatibility and limits

Strict inputs deliberately reject unrelated fields, incomplete coordinate groups and conflicting selectors. Camera callers must select `player_name`, `players`, or `all_players:true`. Existing sequence `type` syntax remains supported alongside `{tool, arguments}`. Clients that parsed presentation-oriented text should read `structuredContent` or parse the canonical JSON text.

Schemas can express structural requirements; availability, inventory, permission, native block compatibility and other live world conditions still require runtime checks. Sequence preflight is not transactional rollback. When a write has an unknown outcome, inspect state or its existing job receipt before considering another mutation.

The result cache is ephemeral and shared; other requests can evict entries before their expiry. Resource failures never imply a failed mutation. Diagnostics exclude input requests rejected by the MCP SDK and measure handler executions rather than end-to-end model task success. This phase does not establish that the current catalog is optimal for every model.

Dynamic profiles, new entity/checkpoint tools, generic undo and LLM task-selection benchmarks remain follow-up experiments from the audit. This implementation does not add them without evidence that they improve the supported workflows.

## Validation on 2026-10-04

| Check                                                    | Result                                                                                                                                                                                                                                                         |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full Bun suite                                           | **990 passed, 0 failed**, 7,884 assertions across 59 files; 33.93 seconds. Baseline: 756 tests.                                                                                                                                                                |
| Source/test typechecks, lint, format check, server build | All passed.                                                                                                                                                                                                                                                    |
| `bun run pack:build`                                     | Passed; committed JavaScript rebuilt from TypeScript.                                                                                                                                                                                                          |
| BDS runner image                                         | Build passed; all six core fixture entry points bundled inside the image with no missing runtime dependencies.                                                                                                                                                 |
| Project skill validator                                  | All five modified skills passed.                                                                                                                                                                                                                               |
| Real BDS core manifest                                   | All six selected suites passed: basic, scene, scan, catalog, blocks and resources.                                                                                                                                                                             |
| Native scenario detail                                   | Basic: 7 checks passed, 3 network-player checks skipped. Scene: 873 blocks, 4 owned mobs, 0 failures. Scan: 7/7 groups. Catalog: 17/17 groups, including all ten shapes. Blocks: 35 fixture calls plus cleanup. Runtime metadata and typed persistence passed. |
| Native camera fixture                                    | 6 checks passed, 0 failed, 0 unsupported; two owned simulated players removed afterward. Tests command acceptance and exact target receipts, not rendered human camera state.                                                                                  |

The core profile ran with `MCP_URL=http://localhost:8060`, the disposable stack's test token, `BOT_WAIT_MS=0` and `BDS_TEST_PROFILES=core`. The stack used `MCP_AGENT_MODE=manual`. The camera fixture ran separately. Recovery/model-dependent profiles and the full named-player/access profile were not selected; fake-MCP authorization, cancellation, uncertain-outcome and schema parity tests passed in the full Bun suite. No claim is made that those unselected native profiles passed.

Local run artifacts: `/private/tmp/mcp-contract-final-tests.log`, `/private/tmp/mcp-contract-core-suites.json`, `/private/tmp/mcp-contract-core-suites.log`, `/private/tmp/mcp-contract-camera-final.log`, `/private/tmp/mc-tool-contract-camera/camera-contract.json`. The final native scan render was visually inspected. The disposable test stack is torn down after validation.

## Discovery measurement and remaining design decision

The [measurement artifact](tool-contract-implementation.metrics.json) records UTF-8 bytes of the minified `tools/list` definitions, including schemas and annotations. These are **not tokenizer counts or model task-performance results**.

| Catalog       | Audit baseline |   Implemented | Tool count |
| ------------- | -------------: | ------------: | ---------: |
| Administrator |   60,773 bytes | 249,102 bytes |         22 |
| Gameplay      |   20,133 bytes |  64,229 bytes |          4 |

Explicit operation/selector variants and common output schemas cost more discovery bytes than the former incomplete schemas. Standard JSON Schema references reduce the implemented administrator payload from 283,889 to 249,102 bytes (12.25%) without changing accepted inputs. Full goal policy text moved to a resource, reducing that description to 934 characters, but overall discovery is larger. This is a correctness improvement with a measured context-cost regression, not a token-efficiency win.

Before claiming the catalog is optimal, run the audit's controlled task comparison with actual tokenizer and task-success measurements. Compact role/task profiles and further shared-schema factoring are candidates for that next experiment; this change preserves existing workflows and permissions.
