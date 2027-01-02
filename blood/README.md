# The bridge in Blood

The MCP bridge of this repository in [Blood](https://github.com/anomalyco/blood), a
pre-alpha language. It works with the unmodified behavior pack and with MCP
2026-07-28 clients, and does what the TypeScript bridge in `src/` does, which is the
reference. [AGENTS.md](../AGENTS.md) says how the two are kept in step.

Do not deploy it: Blood's ownership checker has known gaps, its TLS is unaudited, and
its APIs change without backward compatibility.

```sh
blood test
blood build -o bridge
MCP_BRIDGE_TOKEN=... ./bridge --port=8059 --mcp-port=8060
MCP_BRIDGE_TOKEN=... ./bridge call world '{"action":"get_time"}'
```

`package.blood` pins Blood 0.0.30. The build needs Clang 18 or newer (Apple Clang 17+ on macOS arm64; Clang 16+ on x86-64).

## What it does

| Tool              | Supported                                      | Missing               |
| ----------------- | ---------------------------------------------- | --------------------- |
| `agent`           | Every action, for each role                    |                       |
| `agent_goal`      | Every goal and action, for each role           |                       |
| `observe`         | Every quality, for restricted callers          |                       |
| `execute_command` | All commands                                   |                       |
| `world`           | Every action                                   |                       |
| `effects`         | `add`, `list`, `remove`, `clear`               |                       |
| `sounds`          | `play_player`, `play_world`                    |                       |
| `blocks`          | Every action                                   |                       |
| `block_query`     | Every op                                       |                       |
| `look`            | Any player's eyes or a free camera             |                       |
| `minecraft_wiki`  | Every action, over HTTPS                       |                       |
| `scan`            | Every action                                   |                       |
| `entities`        | Every op                                       |                       |
| `biome`           | `list`, `get`, `locate`                        |                       |
| `player`          | Every action                                   |                       |
| `persistent_data` | `get`, `set`, `delete`, `list_keys`            |                       |
| `build_shape`     | Every shape, `build` and `describe`            |                       |
| `schematic`       | Every action                                   |                       |
| `system`          | Every scoreboard and screen action, `sequence` |                       |
| `camera`          | Every action                                   |                       |
| `batch`           | Up to 1,000 commands                           |                       |
| `jobs`            | Every action, for each role                    |                       |
| `embodied_agent`  | Every action                                   |                       |
| `sequence`        | 1–100 steps for the tools in this table        | Steps for other tools |

It also has bearer authentication, Host and Origin checks, held polls, `subscriptions/listen`, and a
clean shutdown on SIGINT and SIGTERM. A call stops when its client hangs up, and controllers take
turns. The holder of a player's token gets 21 small tools of its own.

## Access

| Endpoint      | Token                           | Can use                                                                                            |
| ------------- | ------------------------------- | -------------------------------------------------------------------------------------------------- |
| `/mcp`        | `MCP_BRIDGE_TOKEN`              | Every tool but `observe`, and every resource                                                       |
| `/mcp/agent`  | One in `MCP_AGENT_CREDENTIALS`  | `agent`, `agent_goal`, `observe` and `jobs`, for its own players, and its own results and receipts |
| `/mcp/player` | One in `MCP_PLAYER_CREDENTIALS` | The 21 tools of one player, and its own kept results                                               |

A token works at its own endpoint only. The settings are those of the TypeScript bridge:

- `MCP_AGENT_MODE`: `manual` turns managed players on. The default is `off`.
- `MCP_AGENT_SPAWN`: where players appear, `{"x":0,"y":64,"z":0}` for example.
- `MCP_AGENT_PROFILES`: other ways for players to begin, which an administrator chooses by name with
  `X-MCP-Agent-Id`.
- `MCP_AGENT_CREDENTIALS`: `{"NAME":{"token":"..","max_agents":4,"spawn":{..}}}`.
- `MCP_PLAYER_CREDENTIALS`: `{"PLAYER_ID":{"token":".."}}`.
- `MCP_ALLOWED_HOSTS` and `MCP_ALLOWED_ORIGINS`: lists with commas. A host may be `10.0.0.*`.
- `MCP_CONTROLLER_IDLE_MS`, `MCP_MAX_CONTROLLERS`, `MCP_MAX_IN_FLIGHT` and `MCP_SSE_KEEP_ALIVE_MS`.
- `MCP_PORT`, and `PACK_BIND_HOST`: an IPv4 address or `localhost`.
- `TYPESAFE_API_KEY` and `TYPESAFE_MODEL`: the decision service that `protect` and `hunt` need.

A bridge with wrong settings does not start, and says which one is wrong but not what it holds.

A client names its controller with `X-MCP-Controller-Id`. Only one controller at a time can move a
player. The bridge renews its lease every 3 seconds, and gives the player back when the controller
releases it, sends nothing for a minute, or the bridge stops.

A player sees through its own eyes: blocks and creatures as angles and distances, its inventory, and
what it hears and feels. Its answers never hold a coordinate, the ID of anything, the name of the world
or the reason behind an error, only a code such as `NO_TARGET`.

## Calling a bridge from a shell

`bridge call [tool '{"argument":"value"}']` lists the tools of a running bridge, or calls one, and prints
the result as JSON. The status is 0 whenever there is a result, even one that says that the tool failed,
1 when there is none, and 2 for an unknown command. It reads:

- `MCP_URL`: the bridge, `http://localhost:8060/mcp` if not set.
- `MCP_BRIDGE_TOKEN`: the token, or `MCP_PLAYER_TOKEN` if the address ends in `/mcp/player`.
- `MCP_CONTROLLER_ID`: a name for the controller. Without it, each call has a random one. Either way the
  controller gives its players back when the call ends.

`bridge controller NAME GOAL` takes a character of a running bridge and pursues one goal with it:

```sh
MCP_AGENT_TOKEN=... TYPESAFE_API_KEY=... ./bridge controller Tim '{"type":"follow","entity_id":"..."}'
```

GOAL is a `follow`, `farm` or `retreat` goal of `agent_goal`. The decision service chooses every step, for
at most 64 actions and one minute. The result is one line of JSON. The status is 0 if the goal was
reached, 1 if not, and 2 for a wrong number of arguments. SIGINT and SIGTERM end the run, which stops the
character, prints its result and gives the character back. A second one ends the program at once. It
reads `MCP_CONTROLLER_URL`, which must end in `/mcp/agent`, `MCP_AGENT_TOKEN`, `TYPESAFE_API_KEY` and
`TYPESAFE_MODEL`.

`bridge embodied PLAN` plays a character with that player's own token, as `embodied_agent` does inside the
bridge. PLAN is the plan of that tool:

```sh
MCP_PLAYER_TOKEN=... TYPESAFE_API_KEY=... ./bridge embodied '{"intent":"Explore the area and look for oak."}'
```

It prints its report as one line of JSON. The status is 0 if the plan was completed, or if the time of a
`survive`, `explore` or `intent` plan was over, and 1 otherwise. SIGINT and SIGTERM end the run. An action
that is under way is finished first and noted in the memory file. The same signal again ends the program at
once. On stderr there is only the usage, a code such as `TYPESAFE_API_KEY_REQUIRED`, or a general hint,
because anything else could show a secret. It reads `MCP_PLAYER_URL`, which must end in `/mcp/player`,
`MCP_PLAYER_TOKEN`, `JEV_MEMORY_DIR`, `TYPESAFE_API_KEY` and `TYPESAFE_MODEL`. The name of the memory file
follows from the address and the token, and is the one that `src/controller/embodied/cli.ts` uses.

## Resources

These resources match the TypeScript bridge:

- `minecraft://results/{id}/{part}`: a result over 32 KB, or its pictures after the fourth. It is kept
  for five minutes and read in pages.
- `minecraft://operations/{id}`: what became of a task. Messages about lost answers name it.
- `minecraft://blocks/{block}` and `minecraft://block-catalog/{prefix}/{offset}`: the game's blocks.
- `minecraft://diagnostics/tools`: how often each action ran, and how long it took.
- `minecraft://help/agent-goal`: what each goal does, for administrators and agents.

A sequence checks every step before it runs the first.

- `hub.blood`: the queue between tool calls and the pack.
- `wake.blood`: `Hub`, the state that all threads share, and how they wake each other. A thread that has
  to wait takes a nap for one topic. Whoever changes something that ends such waits counts it in
  `State.signals`, and calls `Hub.tell` afterwards unless it naps itself. Never add a loop that sleeps
  and looks again.
- `calls.blood`: the requests under way: whose they are, which thread works for them, and whether the
  client is still there.
- `crew.blood`: the threads that answer requests, which start when they are needed.
- `queue.blood`: what a poll gets next, and how much of it.
- `capacity.blood`: room for scans and reads, and reads that equal calls share.
- `pack.blood`: the HTTP API that the pack polls.
- `mcp.blood`: the MCP endpoints.
- `envelope.blood`: reads a message and checks it against its headers.
- `listen.blood`: the streams of `subscriptions/listen`.
- `callers.blood`: tokens, roles, allowed hosts and the settings about managed players.
- `controllers.blood`: controllers, how many there may be, and their leases on players.
- `changes.blood`: what the pack reports about players and jobs without being asked.
- `agents.blood`: the service behind managed players, and the `agent` tool.
- `agent_args.blood`: the schemas and checks of players' actions, which `jobs` shares.
- `agent_policy.blood`: what restricted callers may do, checked again before anything is sent.
- `observe.blood`: the `observe` tool of agents.
- `player_mode.blood`, `player_tools.blood`: the tools of `/mcp/player`, and their list.
- `player_binding.blood`: the same tools for a player that the bridge itself plays, as `embodied_agent`
  needs them.
- `command_line.blood`: `bridge call`.
- `session_client.blood`: a client that keeps one controller open over many calls and can end a call early.
- `controller_command.blood`: `bridge controller`.
- `embodied_command.blood`: `bridge embodied`.
- `web_address.blood`: addresses as `new URL` reads and writes them.
- `performance.blood`: the counters of `/api/status`.
- `drawing.blood`: whose turn it is to draw a large picture.
- `wiki.blood`: the `minecraft_wiki` tool.
- `wiki_http.blood`: asks the wiki, on threads of its own.
- `tools.blood`: tool dispatch, shared helpers, `execute_command` and `block_query`.
- `world.blood`, `effects.blood`, `sounds.blood`, `blocks.blood`: one tool each.
- `sequence.blood`: the `sequence` tool, and the `sequence` actions of the other tools.
- `jobs.blood`: the `jobs` tool with blueprints, and the requests about jobs that `batch.blood` shares.
- `batch.blood`: runs many commands as one job in the pack, for `batch` and for spawns without a group.
- `system.blood`, `camera.blood`: one tool each. The hub keeps which call controls which camera.
- `areas.blood`: temporary ticking areas for the tools that change or read far chunks.
- `reader.blood`: reads a box of blocks, in slices, with its chunks loaded if necessary.
- `scan.blood`, `scan_args.blood`: the `scan` tool and its argument checks.
- `surface.blood`: reads the surface of the ground, with the same sending and loading as `reader.blood`.
- `survey.blood`, `site.blood`: the analysis for `survey` and `validate_site`.
- `text_views.blood`: cross-sections, floor plans and maps as text.
- `snapshots.blood`: what scans saw, for 30 seconds and one controller each.
- `results.blood`: splits a result into the reply and what is kept, and reads the pages.
- `receipts.blood`: what became of each task, for the caller that sent it.
- `resources.blood`: the MCP resources, and the timings of the tools.
- `entities.blood`, `biome.blood`: one tool each. `biome` keeps the biome list and the queue of
  `locate` calls in the hub.
- `player.blood`, `persistent.blood`: the `player` and `persistent_data` tools.
- `geometry.blood`, `optimizer.blood`: the blocks of each shape, and merging them into fills.
- `build.blood`, `build_schema.blood`: `build_shape`, and the bulk writes that `schematic` shares.
- `schematic.blood`, `schematic_args.blood`: the `schematic` tool and its argument checks.
- `bricks.blood`: settles overlaps between boxes and merges many blocks into fills at once.
- `block_states.blood`: the usual states of blocks, and turning them with a structure.
- `checkpoint.blood`: copies of regions that `schematic` can put back.
- `export.blood`: structures read from the world, for `capture` and `block_query` `read`.
- `look.blood`, `rays.blood`: the first-person view, drawn by the `bridge.render` files.
- `goals.blood`: the `agent_goal` tool: goals, who owns them, and calls that start, stop and await them.
- `goal_runs.blood`: the threads that pursue goals, the simple goals, and recovery of persistent ones.
- `goal_fights.blood`: the loops of `protect` and `hunt`.
- `protect_policy.blood`, `hunt_policy.blood`, `reactive_policy.blood`: what a goal may do now, and what
  the decision service gets to know. These and the files below decide; the three above act.
- `combat_facts.blood`, `combat_prompts.blood`, `shield_followup.blood`: what these policies share.
- `tactics.blood`, `goal_progress.blood`, `goal_feedback.blood`: the steps of a fight with their limits,
  retries and records, and the rest of the goals that needs no managed player.
- `goal_view.blood`, `goal_order.blood`, `goal_args.blood`, `goal_help.blood`, `goal_json.blood`:
  observations, actions and answers, the tool's arguments and help, and JSON as JavaScript writes it.
- `jev.blood`, `decision_payload.blood`, `decision_scheduler.blood`: the client of the decision service,
  its size limits, and whose turn it is.
- `embodied_service.blood`: the `embodied_agent` tool: which players the bridge plays, and calls that
  start, pause, stop and remove them.
- `embodied_play.blood`: the threads that play, and what they do with the orders of a run. They reach the
  player through a `Seat`, which is either in the bridge or in `bridge embodied`.
- `embodied_run.blood`: one run of an embodied agent, step by step. The `embodied_*` files decide, and
  nothing but `embodied_memory.blood` touches the system.
- `embodied_skills.blood`, `embodied_moves.blood`, `embodied_social.blood`: what the player may choose
  from, where it may step, what it may operate, and how it stays with others.
- `embodied_defense.blood`, `embodied_role.blood`: reflexes, and going on without a new question.
- `embodied_frame.blood`, `embodied_args.blood`: the answers of the player tools and the commands for
  them, and the arguments of `embodied_agent` with the plan they describe.
- `embodied_memory.blood`, `embodied_vision.blood`, `embodied_pause.blood`, `embodied_letters.blood`: the
  memory file, when a picture helps, pausing, and names as JavaScript compares them.
- `fields.blood`: strict argument checks, JSON objects and JavaScript number text.
- `hints.blood`: the advice added to failure messages.

## Parity with the TypeScript bridge

```sh
bun install --frozen-lockfile # at the repo root
blood build -o bridge && bun parity/all.ts
```

`parity/all.ts` runs every comparison that needs no Minecraft, one after another, in about 15 minutes.
`--only=tools,agents` runs some of them, and `--part=1/3` a share, as CI does on Linux.

`bun parity/tools.ts` sends the same calls to both bridges, each with its own simulated pack. It
compares the tasks, the results and the advertised schemas, and takes under 30 seconds.
Accepted differences are listed in the script with their reasons.

Bun takes some functions from the system, and those of macOS and Linux differ: the last bit of
`Math.hypot`, and the newest letters of Unicode. Blood follows Bun on macOS. `parity/steady.ts` has the
TypeScript side do so on every system.

Without a path, the scripts compare the file `bridge` in this directory. They refuse to start when it is
older than any of the sources, since it would fail for reasons that are long gone.

`bun parity/sequence.ts` does the same for `sequence`, `batch`, `camera` and `system`, about 2,300
calls in 20 seconds. Its simulated packs also stop polling, lose answers and drop the connection.
`--part=tools|steps|lost|random` runs one part, and `--seed=N` changes the random calls.

`bun parity/resources.ts` compares lists, receipts, kept results page by page, odd addresses and
what is dropped when room runs out, in 15 seconds.

`parity/sequence-real.ts` compares such calls on a real server, but the server has no players, so it
cannot show a camera or a title.

`bun parity/jobs.ts` compares `jobs` and the spawns that no group owns: about 3,100 calls in 15
seconds, with the worlds that the jobs leave. It covers backpressure, full buffers, forgotten jobs,
waits, lost answers, dropped connections and packs that do not report the ends of jobs, and it streams
9,000 operations with the published client. `--part=requests|streams|spawns|lost|random` runs one part,
and `--seed=N` changes the random calls. `parity/jobs-real.ts` runs 53 such calls on a real server.

Run one copy of `tools.ts` at a time: each leaves thousands of closed connections behind, and several
copies can use up the outgoing ports of a Mac. Calls then fail with `EADDRNOTAVAIL`.

`bun parity/transport.ts` compares what surrounds a call: headers and odd messages, streams, clients
that hang up at every task of a call, turns between controllers, limits, and calls whose world changes.
It also checks for every role how many controllers there may be, when they go, and that nobody can read
what others leave behind, and the counters of `/api/status` after every kind of call. That is about 2,200
checks in 40 seconds. `bun parity/wiki.ts` compares `minecraft_wiki` against a
wiki on this machine, with 1,490 checks in half a minute: odd, broken, slow, large and redirected
answers, bad certificates, and clients that hang up. It needs `openssl` 3.4. Both scripts take
`--part=NAME` and `--seed=N`.

`bun parity/agents.ts` compares managed players for every role: about 2,000 calls and 1,700 tasks in 25
seconds, from several controllers at once, on a simulated world that follows the pack's rules for
owners and queues (`agent-world.ts`). There an action ends once a call waits long enough for it, or
when something else ends it, and not by the clock, so that a busy machine changes nothing. Hang-ups and
other events come when a call can get no further by itself. Only the cases about time use the clock. It
covers every token at every endpoint, wrong settings,
conflicts, releases, renewals, idle controllers, retries, hangups, lost answers, dropped connections,
old packs, and restarts of the bridge and the world. It compares the text of each action, the schemas
and the pictures, and asks both restriction policies about 106,000 actions.
`--part=access|actions|control|views|jobs|lost|lists|policies|random` runs one part, and `--seed=N`
changes the random calls. `policies` needs `blood` in the `PATH`.

`parity/agents-real.ts` makes 81 such calls on a real server: players walk, dig, build a blueprint, look
and change hands. Its first lines show the settings that it needs.

`bun parity/player-mode.ts` compares the tools of three players' tokens: about 1,700 calls in a minute,
with every action, wrong and changed arguments, random and malformed views, chats and hits during a
wait, administrators who take the same players, hang-ups, lost answers, restarts and old packs. It
searches every answer to a player for things that a player must not learn: the simulated world
(`player-world.ts`) gives each of them a value that appears nowhere else.
`--part=calls|scenes|control|lost|packs|crowd|random` runs one part, and `--seed=N` changes the scenes,
the crowd and the random calls. `parity/player-mode-real.ts` compares 41 results of two players on a real
server. Its first lines show how to start it.

`bun parity/player-binding.ts` plays 13 scripts through `bindPlayer` and through `player_binding.blood`:
claims, cancelled looks, closing at bad moments and lost worlds. It needs `blood` in the `PATH`.
`bun parity/command-line.ts` runs both clients against both bridges and against servers that answer
badly, and compares what they send, print and return. Then it stops bridges with one signal after another:
65 bridges and 77 calls in 19 seconds.

`bun parity/controller.ts` runs `bridge controller` and `src/controller/cli.ts` against the same bridges
with a fake decision service: 294 runs of both in 75 seconds. A proxy between them sends signals,
drops connections and breaks answers at every message. In three scenes the minute of a run ends during a
look, a question or an action. It compares the messages, the tasks, the
questions, stdout and the exit status. A case is played again when the programs took different times, and
the best time of each counts. `--only=TEXT` runs the cases with that name. It needs `blood` in the `PATH`. `parity/controller-real.ts` runs nine goals with both programs on a real server. Its first
lines show how.

`bun parity/embodied-command.ts` does the same for `bridge embodied` and `src/controller/embodied/cli.ts`:
346 runs of both, also with memories from earlier runs, broken memory files, wrong settings and signals
during a look, a question or an action. It compares the pictures, stderr and the memory files with their
names and rights too. It also runs `parity/addresses.ts`, which compares how both read 20,000 oddly spelled
addresses. `parity/embodied-command-real.ts` plays seven plans with both programs on a real server.
`parity/terminal.ts` is the proxy that these scripts share.

`bun parity/goals.ts` runs the same goals on both bridges, some 300 in a minute, and compares every task,
every question to the decision service, every result and the last state, in order and character by
character. It needs `blood` in the `PATH`, because it builds a bridge (`parity/goals.blood`) that asks a
fake service on this machine. The worlds follow a script (`goal-scenes.ts`): what a player sees depends
on how often it looked and acted, not on the clock (`goal-world.ts`). The script checks each time for
being plausible, and then leaves it out. `--part=simple|guarding|persistent|hunting|control|lost|many|random`
runs one part, `--only=TEXT` one scene, and `--seed=N` changes the 150 random fights. `--bridge=PATH`
takes a bridge that `bun parity/goals-real.ts build PATH` made. Any other bridge would send the questions to the real service, so
this script, `embodied-service.ts` and `stopping.ts` refuse it.

`parity/goals-real.ts` runs 12 goals on a real server: follow, farm and retreat, and protect and hunt
against the fake service. Its first lines show the settings that it needs.

## The wiki

`minecraft_wiki` asks `https://minecraft.wiki` with Blood's own TLS library. It checks the chain up to
the certificates that the system trusts, the host name, the dates and what each certificate is for, and
there is no way to turn that off. `HTTPS_PROXY`, `NO_PROXY` and `NODE_EXTRA_CA_CERTS` work.

Do not use this library for secrets. It is young, nobody has audited it, and its authors list 21 chains
in a public test suite that it accepts and should not. It does not ask whether a certificate was
revoked. Here a request holds only the question, and a caller must not trust the text of a wiki anyway.

It differs from the TypeScript bridge in these points:

- It speaks TLS 1.3 only.
- It refuses an answer of more than 64 MiB, and asks 32 questions at once. More have to wait.
- It opens a connection for each question. TypeScript keeps one open for the next.
- Some texts for answers that are not JSON or have an odd form are its own.

## Measurements

Taken on 2026-12-23 and 24 on Apple Silicon against the native TypeScript bridge, whose
file and memory include the whole Bun runtime.

|                                   | Blood  | TypeScript |
| --------------------------------- | ------ | ---------- |
| Executable                        | 6.4 MB | 75 MB      |
| Startup                           | 5 ms   | 30 ms      |
| Memory after the run below        | 9 MB   | 58 MB      |
| One block read, Bedrock 1.26.71.1 | 101 ms | 101 ms     |
| Eight block reads at once         | 101 ms | 101 ms     |
| One command                       | 199 ms | 202 ms     |
| Scan of 16x16x16 blocks           | 401 ms | 400 ms     |
| Scan of 32x32x32, the most        | 2.2 s  | 2.3 s      |
| Scan of 32x32x32 blocks of air    | 300 ms | 301 ms     |

The bridge starts with 12 threads and 6 MB. Each call that finds all threads busy starts another, which
holds some 200 KB and stays: after 120 calls at once it has 33 MB. The first question for the
wiki adds some 15 MB and takes a quarter of a second longer, because it reads the certificates of macOS.
Later ones take 5.6 ms on this machine, against 2.8 ms for TypeScript,
plus the time of the wiki.

Since 2026-12-26 both bridges ask for a whole scan at once, and the largest one takes 1.0 s
([measurements](../docs/tool-performance.md#sixteen-slices-at-a-time), `parity/load-real.ts`).

The scans are medians of a noisy, shared machine; the large ones varied by 0.5 s on both
sides. The game's 50 ms ticks and its block reads set the last six rows, not the language. Repeat them with:

```sh
bun run build                        # from the repository root
blood build -o /tmp/blood-bridge     # from this directory
parity/real.sh parity/reads.ts blood=/tmp/blood-bridge ts=../dist/bedrock-mcp
parity/real.sh parity/scan-real.ts blood=/tmp/blood-bridge ts=../dist/bedrock-mcp
```

`parity/request-speed.ts` times whole requests with a fake game that answers at once, so that only the
bridges count. Milliseconds from request to result, and of processor time, on an M1 Max on 2026-12-25:

| Request                   | TS → Blood | Processor time, TS → Blood |
| ------------------------- | ---------- | -------------------------- |
| `tools/list`              | 12 → 1.0   | 11 → 0.15                  |
| One simple call           | 5.8 → 5.6  | 1.1 → 0.4                  |
| 16 at once, each          | 6 → 1 to 6 | 0.3 → 0.16                 |
| Scan of 32x16x32 as text  | 10 → 10    | 2.3 → 1.5                  |
| The same with its picture | 29 → 13    | 22 → 5                     |

Both bridges wait 4 ms for more work before they answer a poll, which a simple call mostly consists of.
Whether calls that come at once meet that pause is luck in Blood, which explains the wide range.
On a real server these gains disappear behind the ticks: there a scan of 16x16x16 took 445 ms with this
bridge, 455 ms with the one before it and 451 ms with TypeScript.

`bun parity/scan.ts /tmp/blood-bridge` compares `scan` with the TypeScript bridge on fake
worlds, without Minecraft. `--parts=4 --part=0` runs a quarter of it.

`bun parity/survey.ts /tmp/blood-bridge` does the same for surveys, site checks, plans and
snapshots: some 1,700 cases in 35 seconds, with changed arguments, unloaded and unreadable ground,
invalid answers, lost connections, and expired and foreign snapshots. Both scripts compare the exact
text of the results and every pixel, and accept no difference but random handles and times.

## The first-person view

`look` casts the same rays as the TypeScript bridge and draws the same pictures, mobs
included, pixel for pixel. Drawing and encoding take 3.5–4.8 ms, against 7.6–11.0 ms for
the TypeScript code under Bun (`parity/first-person.ts`). `parity/look-real.ts` compares
pictures of a real world. There, casting the rays in the game takes most of the time.

## The 3D and terrain views

The isometric, elevation, plan and terrain pictures are pixel-exact too, with one rare
exception: a few entities at odd angles, because JavaScript's sine is sometimes one bit
off and Blood's port rounds correctly. `parity/views.ts` checks both facts. `scan` returns
these pictures, one task per view; `parity/look-real.ts` compares some of a real house.

Medians in milliseconds from `parity/render-speed.ts`, one thread, on a busy M1 Max:

| Scene                   | Draw, TS → Blood | Draw and encode, TS → Blood |
| ----------------------- | ---------------- | --------------------------- |
| Solid 32³, 4 views      | 54 → 5.2         | 89 → 12                     |
| Mixed 64×32×64, 1 view  | 38 → 4.2         | 45 → 7.0                    |
| Mixed 64×32×64, 4 views | 125 → 14         | 158 → 26                    |

Four views on four tasks take 3.3 and 7.7 ms. Blood compresses at level 3 and TypeScript at level 6,
because level 6 takes three times as long here. The files are some 6 to 17% larger for that. So pictures of
almost 2 MiB, the most that a result holds, can come with the result on one side and as a resource on the other.

## Surveys

Medians in milliseconds from `parity/survey-speed.ts`, one thread, on a busy M1 Max. Pictures
include the PNG and its base64.

| Scene                                | Part       | TS → Blood |
| ------------------------------------ | ---------- | ---------- |
| Hills, trees, a lake and houses, 64² | Analysis   | 4.1 → 0.08 |
|                                      | Text maps  | 1.0 → 0.07 |
|                                      | Map        | 11 → 1.5   |
|                                      | 3D picture | 173 → 14   |
| Checkerboard, 64²                    | Analysis   | 9.1 → 0.42 |
| Clear site, 32³                      | Site check | 1.7 → 0.04 |
| Town, 32³                            | Site check | 1.7 → 0.26 |
|                                      | Plans      | 1.7 → 0.18 |

On a real server both bridges give the same text, pictures and resources for 39 calls
(`parity/survey-real.ts`). There a survey of 64x64 takes 1.1 s on both sides, because the game reads
the ground, and 1.2 instead of 1.4 s with four pictures. Showing it again in 3D takes 14 instead of
73 ms.

## Shapes

`build_shape` sends the same fills in the same order as the TypeScript bridge.

`bun parity/build.ts` compares every position and fill of 5,286 shapes, 1,298 rotations and 608
point sets, then 1,573 calls on fake worlds, in about a minute. The only positions that differ
are on a few rings, where JavaScript's sine is one bit off. The script proves that for each.
`parity/build-real.ts` builds 26 shapes on a real server and compares results and blocks.

Medians in milliseconds from `parity/build-speed.ts`, one thread, on a busy M1 Max:

| Shape                      | Blocks | List, TS → Blood | List and merge, TS → Blood |
| -------------------------- | ------ | ---------------- | -------------------------- |
| Sphere, radius 20          | 33,401 | 0.20 → 0.05      | 15 → 0.27                  |
| Ellipsoid, radii 24        | 57,777 | 0.49 → 0.07      | 28 → 0.41                  |
| Cylinder 30x28             | 78,988 | 0.89 → 0.11      | 40 → 0.42                  |
| Ring, radii 50 and 16      | 38,400 | 0.87 → 0.22      | 22 → 1.3                   |
| Helix 50x100, 20 turns     | 6,093  | 0.83 → 0.25      | 4.5 → 0.46                 |
| Bezier curve, 1,000 pieces | 865    | 0.31 → 0.05      | 0.75 → 0.12                |

In the game both bridges take equally long, 0.2 s for a small shape, because the game's ticks
set the pace.

## Structures

`schematic` sends the same tasks in the same order as the TypeScript bridge, and `block_query` `read`
returns the same structures.

`bun parity/schematic.ts` sends the same calls to both bridges, with a fake world each: about 2,500
calls in half a minute, with partial and failed writes, lost answers, dropped connections and older
packs. `--seed` changes the random ones, and `--part` runs one part. KNOWN in the script lists the
accepted differences. `parity/schematic-real.ts` runs 35 steps on a real server.

Medians in milliseconds from `parity/schematic-speed.ts`, from a `plan` request to its result, on a
busy M1 Max. Half or more of Blood's time for the first two goes into reading 4 MB of JSON.

| Structure                             | Fills   | TS → Blood |
| ------------------------------------- | ------- | ---------- |
| 658,503 blocks, no two alike together | 658,503 | 529 → 81   |
| 1.95 million blocks in 560,000 runs   | 423,473 | 552 → 94   |
| 1.95 million blocks in 39,000 runs    | 44,354  | 1698 → 47  |
| 8,000 boxes that overlap              | 23,074  | 471 → 19   |
| 8,000 boxes far apart                 | 8,012   | 569 → 17   |
| 200 boxes                             | 355     | 73 → 6     |

In the game both bridges take equally long, 0.2 s for a small house, as with shapes. A request may
have 4 MiB on both bridges, so a structure without repetition ends at about 650,000 blocks.

## Goals

Each goal that runs has a thread, and owns its player through a controller of the bridge, as in
`agents.blood`. The thread shows how it stands before every wait: for the pack, for the service or for
time. None of these waits holds a lock, so a goal that is stuck holds up nobody. All goals share the four
turns of one decision scheduler, which `run` in `main.blood` makes for whoever asks the service. A thread beside them starts goals and halts those whose time is over.

What the thread of a request sends counts as part of that request: it stops when the client hangs up. So
nothing that outlives its request may run there. On other threads, only the `Caller` and its `Link` decide:
`State.open_ticket` makes the ticket for the link, and `State.close_ticket` ends it. A shutdown sets
`State.stopping` and ends every wait, except those of a link that `drains`. `KnownRoots` reads the certificates of the system once, for every
client that uses TLS.

A call that starts or resumes a goal goes on when its client hangs up: `detached` in `goals.blood` puts
it under a shield. A client that only waits for a goal ends nothing but its own wait.

Goals survive the client that started them, and lost connections as far as their kind allows. After the
world starts again, a persistent `protect` goal brings its player back and goes on. When the bridge itself
stops, it forgets its goals, as the TypeScript bridge does. Looks, questions and waits end at once, but an
action goes on until the pack reports its end (`Link.drains`). Then the goal takes its orders back, and
every player is free. A pack that no longer answers cannot hold the bridge up: one that has stopped
polling is given up after 15 seconds, and every task has a deadline. With a pack that polls and never
answers, stopping during an action took 31 seconds on both bridges.

`bun parity/stopping.ts --bridge=PATH` stops both bridges in the middle of something, 28 times: during an
action, a look, a question or a wait, with a shield held up, with a pack that is slow, silent or gone, and
with several goals and embodied runs at once. It compares the tasks of every character and their order,
the orders that remain, who is free, the memory files, and how long it takes. That is done in 45 seconds.
Without `--bridge` it builds a bridge first. `--only=TEXT` picks scenes by name. `parity/stopping-real.ts` stops both
bridges on a real server while a goal walks its character. Its first lines show how.

With a key, the bridge reads the system's certificates as soon as it starts. The first secure question
then takes 5 ms on this machine, not counting the network, and nobody waits for the 0.2 to 0.8 s of reading.

`bun parity/policies.ts` gives both languages the same observations, answers, arguments and times, and
compares every character of the plans, prompts, requests and records. It asks some 62,000 times in
25 seconds: what the TypeScript tests ask, and random and changed cases (`--seed=N`). KNOWN in the script
lists the accepted differences. `--part=plans|sessions|requests|client` runs one part.
`--part=branches` needs Node, and fails if the cases miss a block of the TypeScript sources that is not
listed as unreachable. `--part=client` runs both clients against a fake service on this machine: slow,
broken, oversized, refused and rate-limited answers, and bad certificates. No script calls the real one.

Medians in microseconds from `--part=speed`, one thread, on a busy M1 Max:

| Scene                  | Read, TS → Blood | Plan, TS → Blood | Request, TS → Blood |
| ---------------------- | ---------------- | ---------------- | ------------------- |
| One attacker           | 1.8 → 9.4        | 6.2 → 7.8        | 8.5 → 3.8           |
| 21 attackers, 37 items | 9.7 → 76         | 59 → 82          | 553 → 328           |
| One quarry             | 1.5 → 6.8        | 4.5 → 4.0        | 3.8 → 2.4           |

Reading an observation is slower than in TypeScript, but takes microseconds a few times a second.

`parity/goal-speed.ts` times a whole fight of a `protect` goal with a fake game and a fake service that
answer at once: 6.5 ms from one look to the next, with a question and an order in between, against
13 ms for TypeScript. Questions share one connection.

The client checks a certificate's chain, name and dates against the roots of the system, and sends
nothing before that. It does not check whether a certificate was revoked. Blood's TLS was never audited,
and its authors advise against using it in production. That is one more reason not to deploy this
bridge with a real key.

## Embodied agents

`Run.next` takes what has happened, the time and whether the run is stopped or asked to pause. It says what
to do next: look, look with a picture, ask, act, save, park or end. It never waits, so its driver can stop
it at any point. A question and a look can be under way at once. `Run.dispatched` counts a question right
before it is sent, and `Run.progress_json` says how the run stands. The comments on `Order`, `Event` and
`Wish` in `embodied_run.blood` are the contract.

`run_goals` gives each run a thread, as it does with goals. That thread looks, acts and writes the memory
file itself. A question or a glance has another thread, and leaves its answer on the desk of the run with
the moment at which it came. So an answer that comes during a look is still weighed as of then. Runs and
goals share the four turns of the decision scheduler. Stopping a run ends its look and its question at
once, but an action goes on until its end is known, even while the bridge stops (`Link.drains`).
Otherwise the memory file would say `unknown`, and nobody could start the player again. A lost connection
ends every run in that world, as in TypeScript. Files go to `JEV_MEMORY_DIR` or `~/.bedrock-mcp/players`.
Blood's library finds the home directory only through `HOME`, while Node also asks the system. With
neither variable set, the bridge writes no such files. It says so when it starts, and in the field
`memory` of every embodied agent.

`bun parity/embodied-service.ts` plays the same scenes on both bridges, each with a simulated pack and a
fake decision service: whole runs, wrong arguments, retries, calls that exclude each other, stops and
pauses at bad moments, clients that hang up, lost connections and worlds, a service that is slow, wrong
or gone, 62 runs at once, goals beside runs, and a shutdown in the middle. Every result, task, question,
picture and file must match. It takes 95 seconds. `--part=NAME` runs one part, and `--seed=N` changes the
random runs. On a real server, `parity/embodied-real.ts` does the same with a few of them.

`bun parity/embodied.ts` compares views, choices, prompts, reflexes, roles, arguments, memory files and
pictures, some 55,000 times, and 9,000 whole runs, all in 13 seconds. A run has a clock of its own, a small
random world and a scripted service. A third of the runs end, stop or pause within a millisecond or so of
something else. Every order has to match in time, content and progress. The script also does what the
TypeScript tests do, and compares every letter of Unicode. `--part=parts|runs|recorded|pictures|files|tool`
runs one part, and `--seed=N` changes the random ones. `--part=branches` needs Node, and fails if the
cases miss a block of the TypeScript sources that is not listed as unreachable. Nothing contacts the real
service.

## Known limits

- `bridge call` does not follow redirects, because they could take the token elsewhere.
- Half of a surrogate pair in an intent, a name or a chat message becomes U+FFFD. JavaScript keeps it.
- `bridge controller` and `bridge embodied` do not take a host in another script than ASCII, because
  that would need the tables of Unicode. Write it as `xn--…`. They do not check whether such a name is valid.
- Every call has a thread. On a small machine that allows fewer than `MCP_MAX_IN_FLIGHT`, further calls
  wait for one.
- When one answer lets several calls go on, the order of their next tasks is open. JavaScript runs them
  one after the other on its only thread. Here each has its own, and keeping an order would have every
  call wait for the slowest computation of another. The same goes for what a call still tidies up after
  its client has hung up, such as a job or a ticking area, and what that client asks next. Only the action
  of a player always stops first.
- JSON may have 128 levels. TypeScript reads deeper requests, which matters only for a value that
  `persistent_data` stores. `std.json.Cursor`, which reads all JSON here, has this limit built in. Only
  `std.json.Doc` can be told another one.
- The decision service must speak TLS 1.3 and answer with at most 8 MiB. A name lookup cannot be
  interrupted, and neither can the reading of the certificates in the first second.
- `tools/call` replies close the HTTP/1.1 connection (`Connection: close` with chunked encoding) instead of pipelining further requests on the same socket, because Blood 0.0.28 `BodyPlan.Worker` routes keep half-closed sockets open across clean peer `FIN` while `Outcome.Pull` reports client hang-ups immediately.
- State names that are not ASCII may come in another order. Minecraft has none.
