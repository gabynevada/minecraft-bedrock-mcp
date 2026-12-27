# Bedrock block-state & ID reference

Canonical encodings verified in-world against the `minecraft-bedrock` MCP server. **Use this instead of the `minecraft_wiki` tool for state lookups** — the wiki truncates Bedrock metadata-bits tables (failed 4/4 lookups in testing). Values here are version-stable; if a build still errors, place one test block per value and confirm with full-state `testforblock` (see Verification).

## Contents

- ID quirks (read this first)
- Stairs
- Slabs
- Logs / pillars
- Doors (two-tall)
- Trapdoors
- Buttons / levers / torches
- Verification

## ID quirks (these bite every time)

| You want                 | Correct Bedrock id                                                      | NOT                               |
| ------------------------ | ----------------------------------------------------------------------- | --------------------------------- |
| Oak door                 | `minecraft:wooden_door`                                                 | `oak_door`                        |
| Oak trapdoor             | `minecraft:trapdoor`                                                    | `wooden_trapdoor`, `oak_trapdoor` |
| Other-wood door/trapdoor | `minecraft:spruce_door`, `minecraft:spruce_trapdoor`, … (wood-prefixed) | —                                 |
| Iron door/trapdoor       | `minecraft:iron_door`, `minecraft:iron_trapdoor`                        | —                                 |

- Numeric data values are invalid here: `setblock x y z trapdoor 0` fails. Always use bracket states.
- Java syntax fails: `[facing=north]`. Bedrock is typed: `["weirdo_direction"=3]`.
- The state string passes through verbatim (only a `minecraft:` prefix is added and it is lowercased). A wrong id/state errors back from Minecraft, not from the tools.

## Stairs

`minecraft:<wood>_stairs["weirdo_direction"=<int>,"upside_down_bit"=<bool>]`

| weirdo_direction | stair ascends toward | use for a roof slope facing |
| ---------------- | -------------------- | --------------------------- |
| 0                | east (+X)            | west side of an N–S ridge   |
| 1                | west (−X)            | east side                   |
| 2                | south (+Z)           | north side of an E–W ridge  |
| 3                | north (−Z)           | south side                  |

For a gabled roof, the two slopes take **opposite** values (e.g. 2 and 3) so each stair's solid back faces up toward the ridge. `upside_down_bit=true` flips it to a ceiling/eave detail.

## Slabs

`minecraft:<wood>_slab["minecraft:vertical_half"="bottom"|"top"]` (note the `minecraft:`-prefixed state name on current Bedrock). `bottom` sits on the floor; `top` hugs the ceiling. A doubled slab is the full block id (`<wood>_planks`), not a slab state.

## Logs / pillars

`minecraft:<wood>_log["pillar_axis"="x"|"y"|"z"]` — `y` = upright trunk, `x`/`z` = horizontal beam along that axis. Same `pillar_axis` for `*_stem`, `*_hyphae`, `quartz_pillar`, `deepslate`, `basalt`, `bone_block`.

## Doors (two-tall)

`minecraft:wooden_door["direction"=<int>,"door_hinge_bit"=<bool>,"open_bit"=<bool>,"upper_block_bit"=<bool>]`

**Trap — `minecraft:cardinal_direction` is rotated 90° from the doorway axis.** On Bedrock doors, `direction` and `minecraft:cardinal_direction` are aliases, and the cardinal name does **not** match the passage axis the closed door blocks (e.g. `"south"` sits on the West edge and blocks an East–West passage, leaving a North–South doorway standing open when unpowered):

| `direction` | `minecraft:cardinal_direction` | Closed leaf sits on | Blocks travel along |
| ----------- | ------------------------------ | ------------------- | ------------------- |
| 0           | `"south"`                      | West (−X) edge      | East–West           |
| 1           | `"west"`                       | North (−Z) edge     | North–South         |
| 2           | `"north"`                      | East (+X) edge      | East–West           |
| 3           | `"east"`                       | South (+Z) edge     | North–South         |

- Use `direction` from the table above, and do not "fix" a readback just because `minecraft:cardinal_direction` looks 90° off from the corridor axis.
- **Place the LOWER half only (`upper_block_bit=false`). The engine auto-generates the matching upper half.** Explicitly `setblock`-ing the upper half throws "unknown error". Then read both halves back to confirm.
- The auto-placed door may not adopt the exact state you intended. If verification fails, clear both blocks and re-place the lower with a fully explicit state, then re-verify.
- `door_hinge_bit` flips the hinge side; `open_bit` set on the lower propagates to the upper (a real linked door — good functional test).
- **Double doors on a 1-thick wall:** two adjacent leaves with _opposite_ `door_hinge_bit` land on opposite faces of the wall — a front/back misalignment that only shows when **closed** (open positions look fine, which hides the bug). _Identical_ `door_hinge_bit` on both leaves keeps them coplanar/aligned; trade-off is both swing the same way rather than parting symmetrically. Always verify a double door **closed**, not just open.

## Trapdoors

`minecraft:trapdoor["direction"=<int>,"open_bit"=<bool>,"upside_down_bit"=<bool>]`

- Single block. Like doors, it auto-assigns a state on placement that may not match your predicate — re-place explicitly with the full state, then verify.
- `upside_down_bit` = hinged at top vs bottom; `open_bit` = swung open.

## Buttons / levers / torches

Facing via `["facing_direction"=<int>]`: 0=down, 1=up, 2=north(−Z), 3=south(+Z), 4=west(−X), 5=east(+X). Wall-mounted blocks face _away_ from the wall they're on. Version-sensitive — confirm one in-world before a large run.

## Verification (non-destructive, state-accurate)

`testforblock <x> <y> <z> <id> ["state"=v,…]` with the **complete** state set:

- Partial state always fails ("did not match expected block state") — you must list every state property.
- Match = block AND state correct. This is non-destructive — prefer it over the destructive `fill … air replace` probe for detailing.
- `scan` images can't show orientation/state. Confirm facing with `testforblock`, or read the actual states with `block_query get`.
- Mismatch control: test the same block with the _wrong_ state value and confirm it fails — proves the probe actually discriminates state.
