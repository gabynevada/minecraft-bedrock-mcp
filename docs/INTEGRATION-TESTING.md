# Integration testing

[Project overview](../README.md) · [Documentation index](README.md)

Use the cheapest tier that can detect the change. Fake-world tests exercise the
bridge and tool contracts; they cannot establish native Minecraft semantics.

## Unit and transport tests

```sh
bun test
```

This includes pure-function tests and transport tests such as
`tests/pack-bridge.test.ts` and `tests/mcp-http.test.ts`. Pull-request CI also
builds the pack, checks types, lint and formatting, builds the bridge, and checks
that committed pack output matches its source.

## Fake-world integration

The harness starts the real MCP server on ephemeral ports, with a fake pack
that speaks the HTTP protocol and models selected world operations:

```text
MCP client → MCP HTTP server → tool → world adapter → pack bridge
           → fake pack → fake world
```

The helpers live in `tests/helpers/`. They test schema, dispatch, authorization,
and modeled command/readback behavior without Docker. They do not reproduce all
Bedrock block states, entity behavior, physics, or scripting restrictions.

```sh
bun test tests/tools-e2e.test.ts
bun run test:auto
bun run test:auto:watch
```

The smoke sweep covers representative workflows and fails on any unsuccessful
case. Use the full test suite for broader tool coverage.

## Real Bedrock validation

Use only a disposable test world: these suites edit blocks, create entities,
and some restart the bridge or BDS. Follow the
[local-test-world runbook](../.agents/skills/local-test-world/SKILL.md) to prepare,
update, inspect, and tear down the stack:

```sh
.agents/skills/local-test-world/scripts/bds.sh up --scene
BDS_TEST_PROFILES=core bun tests/bds/run-suites.ts
.agents/skills/local-test-world/scripts/bds.sh down
```

The default MCP endpoint is `http://localhost:8060/mcp` with token `e2e-token`,
unless `MCP_BRIDGE_TOKEN` was exported when starting the stack. Set `MCP_URL` and
`MCP_BRIDGE_TOKEN` in the test environment when using different values. The helper
rebuilds the pack on startup; use `bds.sh pack --scene` after pack edits or
`bds.sh bridge` after bridge edits.

The [suite manifest](../tests/bds/suite-manifest.ts) defines independent profiles:

| Profile       | Coverage                                                                        | Prerequisites                                                 |
| ------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `core`        | Basic tools, scene, scan, catalog, blocks, owned groups, construction, receipts | Loaded pack; network-player checks may skip                   |
| `agents`      | Named players, access controls, observation, camera and adapter contracts       | Manual agent mode and test owner credentials                  |
| `recovery`    | Transport and jobs across bridge restarts                                       | Manual agent mode, test owner credentials, host Docker access |
| `performance` | Exact region reads, concurrent workloads and independent controllers            | Isolated flat scene, host Bun and Docker with cgroup v2       |
| `goals`       | Character goal scenarios                                                        | Manual agent mode; inspect fixture model requirements         |

Select profiles explicitly, for example
`BDS_TEST_PROFILES=core,agents bun tests/bds/run-suites.ts`. A core pass does not
imply recovery or goal coverage. The runner records selected and unselected
suites in `BDS_SUITE_REPORT`, defaulting to `/tmp/mcp-bds-suite-results.json`.

For the `agents` and `recovery` fixtures, start or rebuild the disposable bridge
with these test-only values. They match the fixture defaults:

```sh
export MCP_AGENT_MODE=manual
export MCP_AGENT_SPAWN='{"x":24,"y":-60,"z":20}'
export MCP_AGENT_CREDENTIALS='{"team":{"token":"access-team-token","max_agents":2},"other":{"token":"access-other-token","max_agents":1}}'
.agents/skills/local-test-world/scripts/bds.sh up --scene
# If the bridge was already running, rebuild it with the exported environment:
.agents/skills/local-test-world/scripts/bds.sh bridge
```

Keep these credentials confined to the disposable stack. The access fixture
requires the `team` quota to be **exactly 2**: it creates two team characters and
asserts that creation of a third character from another connection fails with
`AGENT_QUOTA_EXCEEDED`. The `other` principal needs at least one slot. These
principals must have no unrelated characters; the fixture removes only its own
`AccessBuilder`, `AccessVisible`, `AccessHidden`, and `AccessOverQuota` names.
The jobs recovery fixture also fits the two-character team quota.

The scene must load and support spawn `(24, -60, 20)` before creating
characters. Leave the optional network bot off for these no-player fixtures.
`MCP_TEST_TEAM_TOKEN` and `MCP_TEST_OTHER_TOKEN` override the access fixture's
client tokens; update the matching bridge credentials too. The jobs fixture
uses the documented token values directly. Individual fixtures can have
additional prerequisites; inspect their headers and the suite manifest.

For a lightweight no-player check against an already running disposable stack:

```sh
bun run test:bds
```

For a one-shot stack that builds containers, runs `core`, and tears down volumes:

```sh
bun run pack:build
bun run test:bds:full
```

The one-shot runner stages the committed pack scripts; rebuild those first after
source edits. Set `BDS_REQUIRE_BOT=1` to require successful network-player checks.
An optional bot skip is not a pass for player coverage. The
[nightly/manual workflow](../.github/workflows/bds-e2e.yml) runs independent
`core`, `agents`, `recovery` and `performance` jobs. Real BDS tests are not part of ordinary
pull-request CI; model-dependent `goals` remain explicitly selected local runs.

The one-shot runner also accepts `BDS_TEST_PROFILES=agents` or `recovery` with
the test credentials above. These profiles require host Bun dependencies and
Docker access, rebuild/start the disposable stack with the local runbook, and
run fixtures on the host so intentional container restarts do not stop the
runner. Core keeps its lightweight container runner.

To reproduce the nightly performance profile, run this from a clean, stopped
disposable stack. It creates the standard scene, runs the three fixtures
serially, collects evidence and tears the stack down.

```sh
BDS_TEST_PROFILES=performance MC_CONCURRENT_SAMPLES=2 MC_SHARED_SAMPLES=2 \
  MC_SHARED_LEVELS=1,4,8 BDS_ARTIFACT_DIR=/tmp/mcp-performance \
  bun run test:bds:full
```

Each fixture writes raw calls and correctness checks in `results.json`.
A successful fixture also produces `performance.json` with its task counter
deltas, latency percentiles and cgroup memory for both containers. The
overall percentiles include setup and cleanup calls. Use the workload
groups and raw calls to compare specific scenarios. Memory snapshots cover
the entire container, including cache. Where available, `peakBytes` is the
high-water mark since container startup and can include earlier fixtures.

The job fails on incorrect coverage or materials, excessive slice counts
for loaded volumes, starvation of cheap reads, timeouts, missing telemetry,
counter resets or outstanding bridge work. Latency and memory measurements
are recorded for comparisons on like hardware. Hosted runners vary in
speed, so the job imposes no fixed millisecond threshold.

Logs, suite receipts and fixture artifacts are copied before containers are
removed, on success and failure. The default destination is
`/tmp/mcp-bds-e2e-artifacts`; set `BDS_ARTIFACT_DIR` to an external directory to
retain separate runs. CI uploads a separate artifact for each profile, including
successful runs. Suite receipts are written after each completed fixture so
earlier results survive interruption.

## World template and versions

The committed `tests/bds/world-template/mcpworld.mcworld` contains a small world
with experiments enabled. The runner combines it with the current pack into
an itzg `MC_PACK` archive that activates the pack. To regenerate the template:

```sh
scripts/make-bds-test-world.sh
# Or package an existing disposable world (the script enables Beta APIs):
scripts/make-bds-test-world.sh --from /path/to/world
```

The stack defaults to `BDS_VERSION=LATEST` because older downloads may no longer
be available. It also accepts a currently downloadable explicit version. The
network bot depends on `bedrock-protocol` supporting the server version and
transport; a newer BDS build can invalidate that coverage independently of pack
checks. Report the tested server version and any skipped suites.

The retired `docker-compose.bds-test.yml` pack simulator is superseded by the
transport/fake-world tests and this real-BDS stack.
