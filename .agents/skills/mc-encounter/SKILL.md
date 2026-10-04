---
name: mc-encounter
description: Run combat encounters in Minecraft Bedrock via the MCP tools — spawn mob/boss waves around a player, buff/rebuff the target, and clean everything up. Use when the user asks to send mobs, waves, bosses, or a fight at a player.
---

# mc-encounter

Directs combat sandbox encounters. The user runs these for fun and iterates live ("send more", "rebuff", "bigger wave", "clean up").

## Locate first

Players move between waves. Every wave: `player get_location <name>` (resolve names via `execute_command list`; pass `player_name` explicitly — see `mc-player`). Spawn relative to the fresh position.

## Spawn a wave

Use `entities` with `op:"spawn", entityType, count, x, y, z, pattern:"ring", radius` at the fresh player position. It loads the region and batches placement. Use bounded `batch` groups for summon features the typed operation does not expose. Useful entities: `zombie skeleton spider creeper husk vindicator evocation_illager witch piglin_brute ravager warden elder_guardian wither ender_dragon vex`.

Top-5 "strongest": ender_dragon, wither, warden, elder_guardian, ravager.

Always send a chat message describing the wave (match the player's language — see `mc-player`).

## Buff / rebuff the target

Effects last 120s — re-apply on request. Standard tank loadout (`execute_command`):

```
effect <name> resistance 120 4 true
effect <name> regeneration 120 3 true
effect <name> absorption 120 4 true
effect <name> health_boost 120 4 true
effect <name> strength 120 2 true
effect <name> speed 120 1 true
effect <name> fire_resistance 120 0 true
effect <name> instant_health 1 4 true
give <name> totem_of_undying 5
give <name> enchanted_golden_apple 12
```

"Help X survive" = apply the loadout AND `kill` the deadliest bosses (ender_dragon/wither/warden) while leaving the rest.

## Explosions

`summon tnt <x> <y> <z>` = primed TNT, ~4s fuse. Ring them 6+ blocks out so a buffed player tanks it. Warn the player; expect terrain damage.

## Timed waves

For a delayed wave, use the current harness's supported timer/wait facility; do not assume a Bash background flag exists. Re-locate the player after waiting, then spawn. A server-side `sequence` supports bounded waits and cancellation, but coordinates are fixed when the plan is submitted.

## Cleanup

Track encounter scope. Prefer `entities remove` with a unique encounter tag when one was assigned, or a bounded type/radius filter that excludes unrelated mobs. The broad commands below are for a user-requested world-wide hostile cleanup:

```
kill @e[family=monster]
kill @e[type=ender_dragon]
```

`family=monster` clears most hostiles incl. withers/wardens/ravagers; ender_dragon needs its own type kill. Follow-up type kills return "No targets matched" when clear.

## Caution to surface (not refuse)

Many withers/dragons/TNT crater terrain and can lag/crash the server. State this plainly and offer cleanup; it's the user's sandbox, so proceed if they confirm.
