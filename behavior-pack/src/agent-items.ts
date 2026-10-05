import type { ItemStack } from "@minecraft/server";
import type { ObservedItem } from "./agent-protocol.js";
const foods = new Set([
  "bread",
  "cooked_beef",
  "cooked_porkchop",
  "cooked_chicken",
  "baked_potato",
  "cooked_mutton",
  "cooked_rabbit",
  "apple",
  "carrot",
]);
/** Mechanics come from native metadata, never item names or lore. */
export function observeItem(item: ItemStack, slot: number): ObservedItem {
  const value: ObservedItem = { slot, type: item.typeId, count: item.amount };
  const durability = item.getComponent("minecraft:durability");
  if (durability)
    value.durability = durability.maxDurability - durability.damage;
  const ench = item.getComponent("minecraft:enchantable");
  if (ench)
    value.enchantments = ench
      .getEnchantments()
      .map((e) => ({ id: e.type.id, level: e.level }))
      .sort((a, b) => a.id.localeCompare(b.id));
  const potion = item.getComponent("minecraft:potion");
  if (potion)
    value.potion = {
      effect: potion.potionEffectType.id,
      delivery: potion.potionDeliveryType.id,
      ...(potion.potionEffectType.durationTicks !== undefined
        ? { duration: potion.potionEffectType.durationTicks }
        : {}),
    };
  if (
    /^minecraft:(wooden|stone|iron|golden|diamond|netherite)_(sword|axe)$/.test(
      item.typeId
    )
  )
    value.capability = "melee";
  if (item.typeId === "minecraft:bow") value.capability = "bow";
  if (item.typeId === "minecraft:golden_apple")
    value.capability = "regeneration";
  if (foods.has(item.typeId.replace("minecraft:", "")))
    value.capability = "food";
  if (
    item.typeId === "minecraft:potion" &&
    value.potion &&
    /^(minecraft:)?(healing|strong_healing)$/.test(value.potion.effect)
  )
    value.capability = "healing";
  // Include full serialized supported mechanics, quantities and custom metadata in identity.
  value.fingerprint = JSON.stringify({
    ...value,
    slot: undefined,
    name: item.nameTag,
    lore: item.getLore(),
    properties: item
      .getDynamicPropertyIds()
      .map((id) => [id, item.getDynamicProperty(id)]),
  });
  return value;
}
