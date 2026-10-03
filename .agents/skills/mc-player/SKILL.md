---
name: mc-player
description: Player management for the minecraft-bedrock MCP tools — resolving names, safe gamemode/teleport choreography, trapping/freeing, and chat language. Use for any action targeting a specific player.
---

# mc-player

## Named managed players

Use `agent {"action":"create","name":"Builder"}` to allocate a simulated player.
Subsequent `agent`, `player`, and `look` calls require `agent:"Builder"` or its
immutable `agent_id`; a shared MCP connection can control several players.
`target:"self"` alone is ambiguous and rejected. Rename changes the control name
and visible name tag; the live Minecraft `player_name` can remain different.
Resolve raw command targets from agent status instead of assuming they match.

`leave` saves supported visible equipment and appearance, `join` resumes the
record, and `remove` deletes it. Skin overrides must pass native readback;
unsupported skin or item metadata is reported rather than silently changed.

## Resolving players

The `player` tools take an **optional** `player_name`. With a single player online it auto-resolves to them (`get_location` with no name returned that player plus a `targetPlayer` field). With **multiple** players online a no-name call is ambiguous and may hit the wrong player. So:

1. `execute_command list` → names of online players (also `player list_all_players` or `world get_players`).
2. Pass `player_name` explicitly whenever you act on a specific player, or whenever more than one player may be online. Relying on auto-resolution is only safe for a known single-player world.

`get_location` returns the feet position: `y` is already the block the feet occupy; `x`/`z` are exact, so floor them for block math.

## Chat language

Use `world` with `action:"send_message"` for broadcast chat, or `player` with `action:"send_message"` and `player_name` for a specific player. Match the player's language — infer it from how they write, or ask. Default to English. If a player states a language preference, honor it for the rest of the session.

## Safe gamemode + teleport choreography

**Don't move a player just to load chunks for a build** — use a `tickingarea` instead (see `mc-build`). The choreography below is for when the player is genuinely the subject (watching a build, being trapped/freed, gear).

To act on a player without killing/trapping them by accident:

- **Before building near/around them:** `set_gamemode <name> spectator`, then `tp`. Spectator = no collision, no fall damage, no suffocation, keeps chunks loaded.
- **Returning to play:** `set_gamemode <name> survival`, then `tp` to the final spot.
- **Never** set survival while the player is mid-air over a deep drop — tp them to safe ground first (a player at y=90 set to survival falls to their death).
- **Travelling to a biome:** `biome locate` only reports x/z (it never moves anyone). The destination chunk is usually unloaded, so its surface height is unknown: spectator, `tp` high above the x/z, let the chunk load, read the ground with `blocks get_top_solid_block` or `scan`, then `tp` onto it before switching back to survival.

## Trapping a player

1. `get_location`, floor to block coords. Feet block = `(fx, fy, fz)`, head = `(fx, fy+1, fz)`.
2. Enclose with `blocks set_block` (use `bedrock` for an unbreakable trap): floor below, ceiling above, and the 4 side columns at BOTH feet and head Y. Leave the 2 player blocks as air.
3. Use `blocks` for placement and `block_query` for readback; raw `execute_command` also reports command failures.

## Freeing a player

Set every trap block back to `air` (restore the floor to `stone`, not air). If the player has already walked away, the cell's chunk may be unloaded and clears will fail ("block couldn't be placed") — note it as harmless leftover debris; clear it next time someone is nearby.

## Gear / enchanting (Bedrock limits)

- `give <name> <item> [count]`; potions use data values, e.g. `give <name> potion 3 22`.
- Bedrock `/give` cannot pre-enchant. `/enchant <name> <ench> <lvl>` only affects the player's **held** item — instruct the player to hold each piece, or accept sword-only enchants.
