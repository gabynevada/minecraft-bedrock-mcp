/** Historical instructions for paid A/B benchmarks only. Production has one
 * canonical combat policy and never imports this module. Candidate state,
 * eligibility, descriptions and native guards always come from live planners. */
import type { TacticalOption } from "../../src/controller/tactical.js";
import type { ChoiceQuestion } from "../../src/controller/jev.js";
function compactBranchInstructions(
  activity: string,
  goal: "protect" | "hunt",
  guard = false
): string {
  return [
    `For activity ${activity}, choose a complete action-item bundle using range, inventory, durability, enchantments, ammo and recovery needs.`,
    "Use feedback.last_behavior and observed outcomes to avoid ineffective repetition; outcomes do not prove causation.",
    "Reassess only for essential missing context, not competing useful options; it neither heals nor creates space.",
    ...(goal === "protect"
      ? [
          "Match the activity to confirmed_attackers.branch_id. Recovery leaves the ward exposed.",
          ...(activity.startsWith("attacker") || activity === "defend" || guard
            ? [
                "Incoming threats may justify pre-arming movement: backsteps for close melee, lateral steps for projectiles when safe. It waits for its condition; proximity alone is no trigger. Moving the guardian does not move the threatened ward. Prefer direct melee when sidestepping repeatedly blocks strikes.",
              ]
            : []),
        ]
      : []),
    ...(guard
      ? [
          "Quiet watch pre-arms a safe direction even with no incoming threats; remain stationary until native sensing triggers. No attack or item is required; empty threats are not missing context.",
        ]
      : []),
    ...(activity === "regroup"
      ? [
          "The checked initial step reduces separation; native guards recheck visibility and every step. Regroup when useful, without automatically abandoning a weakened attacker.",
        ]
      : []),
    ...(activity === "escape" && goal === "hunt"
      ? [
          "Directions passed floor and arena checks; at critical health choose one promptly.",
        ]
      : []),
    ...(activity === "recover" && goal === "hunt"
      ? ["At critical health use known healing promptly."]
      : []),
    ...(activity === "escape" && goal === "protect"
      ? [
          "All listed directions passed floor and boundary checks and are rechecked during execution. At critical health promptly choose one, even without an item or visible attacker. After a completed landing wait, fresh ground options are available.",
        ]
      : []),
    ...(activity === "recover" && goal === "protect"
      ? [
          "At critical health promptly use known healing. A potion that increased health succeeded even if later damage lowered it; using another available potion can help again.",
        ]
      : []),
  ].join(" ");
}

export function historicalPrompts<
  T extends {
    questions: Record<string, ChoiceQuestion>;
    branches: Record<string, Record<string, TacticalOption>>;
  },
>(
  plan: T,
  goal: "protect" | "hunt",
  mode: "baseline" | "compact" = "baseline"
): T {
  const questions = Object.fromEntries(
    Object.entries(plan.questions).map(([key, question]) => {
      const options = plan.branches[key] ?? {};
      const instructions =
        key === "activity"
          ? goal === "protect"
            ? "Keep the player safe while keeping the protector alive to continue protecting. Code excludes idle watching when a confirmed attacker requires a response or the protector's health is critical. Jev can select escape or escape-and-heal when space is needed, especially under sustained incoming damage. Prefer a direction away from observed attackers without abandoning the protected player. Otherwise recovery is optional: escort/watch or recover. Low and falling protector health is an urgent risk signal, not an attack prohibition. At critical health, compare the time and exposure of healing or evading with finishing a confirmed attacker; choose the action most likely to keep both actors alive. A close weakened attacker may be safer to finish, especially when withdrawal would expose the ward. Do not assume an attack will kill, that a potion can be consumed before the next hit, or that retreat is safe. Use current health of both actors, visible enemy health, recent damage, incoming threats and actual available items. Use estimated incoming_threats to decide whether to pre-arm evasive movement. A threat toward the guardian can justify movement without retaliation. A threat toward the ward is not a reason to dodge on its behalf. Use recent measured outcomes to avoid repeatedly blocked maneuvers; steps alone do not prove an attack was dodged. No visible attacker is not proof that combat has ended. unseen_confirmed_attackers says where out-of-view attackers were last seen. An approaching hostile mob has not attacked yet; stopping it before it reaches the ward is valid defense. Select the confirmed attacker most urgently endangering the protected player during combat. Offensive defense is valid: use visible remaining enemy health, distance to both actors, recent damage evidence and previous strike outcomes to decide whether finishing an attacker is faster and safer than regrouping. Regrouping is an alternative, not an automatic priority. Avoid repeated healing or evasive actions that leave an endangered ward exposed. The chase limit bounds pursuit, not self-defense: beyond it, attackers within strike reach may still be fought, but others require regrouping first; do not request impossible attacks or keep defending in place. Incoming melee pressure makes a lengthy bow charge unsuitable; choose a permitted melee, movement or recovery bundle. Unknown health or intent is not evidence that an enemy is weak or harmless."
            : "Hunt down the named quarry players while keeping the hunter alive to keep hunting. The operator chose these quarries; attacking them is the goal of this game. Other entities may be fought only in self-defense after they hit the hunter. Low and falling hunter health is an urgent risk signal, not an attack ban: compare finishing a weakened quarry with healing or creating space. A quarry that gets away can be found again; a dead hunter cannot hunt. Use the current health of both sides, visible remaining enemy health, distance, recent damage, incoming threats and the actual items. Incoming melee pressure makes a lengthy bow charge unsuitable. When several quarries are visible, prefer the one that can be finished fastest and most safely. Unknown health is not evidence that an enemy is weak."
          : mode === "compact"
            ? compactBranchInstructions(
                key,
                goal,
                key === "escort" &&
                  Object.values(options).some(
                    (o) => o.input?.behavior?.kind === "guard"
                  )
              )
            : goal === "protect"
              ? `Assuming activity ${key} is selected, choose its next action and actual inventory item. Match this activity to branch_id in confirmed_attackers. Choose the most useful bounded response; two useful options need not have a single clearly superior answer. Choose reassess only when another fresh observation is needed before a useful action can be chosen. This requests a brief retry, not a strategy change. Consider feedback.last_behavior and observed changes since the previous decision; these are observed outcomes, not guaranteed attribution. Consider range, weapon durability/enchantments, ammunition and recovery needs. Each option is a complete compatible action-item bundle. Use incoming_threats to choose a pre-armed response. Favor backsteps for close melee danger and lateral movement for a projectile path when safe. An armed response waits until its condition is true; proximity alone is not a trigger. Threats toward the ward require protecting the ward; moving the guardian alone does not move the ward. Prefer direct melee if recent outcomes show sidestepping blocked or prevented useful strikes. This preference does not justify reassessment just because left and right are both useful. Consider recent action outcomes: avoid repeating an ineffective approach or attack unchanged. Recovery consumes time while the protected player remains exposed.${key === "escort" && Object.values(options).some((o) => o.input?.behavior?.kind === "guard") ? " This is a quiet watch, not an immediate dodge. Select a safe pre-armed watch direction now even when incoming_threats.threats is empty. Empty threats mean remain stationary while native sensing waits for a future threat, not missing context. No attack or item is required. Reassessing instead leaves the guardian unarmed; equally safe watch directions are all useful." : ""}${key === "regroup" ? " Every listed regroup action has a checked initial step that reduces separation. Choose approach when positional recovery is useful; repeated reassessment does not restore protection. This is bounded movement, not abandoning a weakened attacker automatically. Native code rechecks current visibility and each step." : ""}${key === "escape" ? " Every listed escape direction has passed current floor and leash checks; the executor checks them again during movement. At critical health, promptly choose a listed escape direction to create space, even if no healing item or currently visible attacker is available. Missing an item is not missing context for plain escape. Reassessment does not restore health or create space. Do not repeatedly reassess just because several safe directions are plausible. A completed landing wait means fresh ground options are now available." : ""}${key === "recover" ? " At critical health, use a known healing item promptly. A consumed potion with increased health is successful, even if incoming damage subsequently lowers health. Another available potion can help again; it is not repeating a failed action. Reassessment provides no healing or defense and is not a substitute for an offered escape action." : ""}`
              : `Assuming activity ${key} is selected, choose its next action and actual inventory item. Each option is a complete compatible action-item bundle. Choose reassess only when another fresh observation is needed before a useful action can be chosen. Consider feedback.last_behavior and recent outcomes: avoid repeating an ineffective approach unchanged. Consider range, weapon durability and enchantments, ammunition and recovery needs.${key === "escape" ? " Every listed direction passed current floor and arena checks. At critical health, promptly choose a direction; reassessment does not create space." : ""}${key === "recover" ? " At critical health, use a known healing item promptly; reassessment provides no healing." : ""}`;
      return [key, { ...question, instructions }];
    })
  );
  return { ...plan, questions };
}
