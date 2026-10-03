import {
  EquipmentSlot,
  ItemStack,
  ItemLockMode,
  EnchantmentTypes,
  type Player,
  type Vector3,
} from "@minecraft/server";
import {
  getPlayerSkin,
  PersonaArmSize,
  type SimulatedPlayer,
  type PlayerSkinData,
} from "@minecraft/server-gametest";
import type { AgentAppearance } from "./agent-protocol.js";

export const appearanceCapabilities = {
  fields: ["arm_size", "skin_color"],
  customization: "runtime_readback_required; unsupported changes fail",
  arm_sizes: ["Slim", "Wide"],
  presets: [],
  persona_outfits: "not_verified",
  custom_png: false,
  equipment:
    "standard armor/tools and plain stackable items; unsupported metadata prevents suspension",
  visual_verification: "requires_rendering_client",
};
export function readAppearance(p: SimulatedPlayer): AgentAppearance {
  const skin = getPlayerSkin(p);
  return { arm_size: skin.armSize, skin_color: skin.skinColor };
}
export function applyAppearance(
  p: SimulatedPlayer,
  desired: AgentAppearance
): AgentAppearance {
  const before = getPlayerSkin(p);
  const next: PlayerSkinData = {
    ...before,
    ...(desired.arm_size ? { armSize: PersonaArmSize[desired.arm_size] } : {}),
    ...(desired.skin_color ? { skinColor: desired.skin_color } : {}),
  };
  try {
    p.setSkin(next);
    const actual = readAppearance(p);
    if (desired.arm_size && desired.arm_size !== actual.arm_size)
      throw new Error(
        "APPEARANCE_UNSUPPORTED: arm size did not apply on this server"
      );
    if (
      desired.skin_color &&
      (!actual.skin_color ||
        ["red", "green", "blue"].some(
          (k) =>
            Math.abs(
              desired.skin_color![k as keyof typeof desired.skin_color] -
                actual.skin_color![k as keyof typeof desired.skin_color]
            ) > 0.01
        ))
    )
      throw new Error(
        "APPEARANCE_UNSUPPORTED: skin color did not apply on this server"
      );
    return actual;
  } catch (e) {
    p.setSkin(before);
    throw e;
  }
}
interface SavedItem {
  type: string;
  amount: number;
  name?: string;
  lore: string[];
  damage?: number;
  enchantments: { type: string; level: number }[];
  keep: boolean;
  lock: ItemLockMode;
  place: string[];
  destroy: string[];
  properties: Record<string, string | number | boolean | Vector3>;
}
export interface SavedEquipment {
  selected: number;
  slots: Partial<Record<EquipmentSlot, SavedItem>>;
}
const slots = [
  EquipmentSlot.Head,
  EquipmentSlot.Chest,
  EquipmentSlot.Legs,
  EquipmentSlot.Feet,
  EquipmentSlot.Offhand,
  EquipmentSlot.Mainhand,
];
function encode(item: ItemStack): SavedItem {
  const standard =
    /^minecraft:(?:(?:iron|golden|diamond|netherite|chainmail)_(?:helmet|chestplate|leggings|boots)|(?:wooden|stone|iron|golden|diamond|netherite)_(?:sword|pickaxe|axe|shovel|hoe)|turtle_helmet|elytra|bow|trident|mace|fishing_rod|shears|flint_and_steel)$/;
  // Colored leather, shields/banners, charged crossbows, containers, books and
  // maps have native data this codec cannot faithfully read. Reject them.
  if (
    !standard.test(item.typeId) &&
    !(
      item.isStackable &&
      !/potion|arrow|map|book|banner|firework|stew|bucket|egg|bundle|shulker|leather|shield|crossbow/.test(
        item.typeId
      )
    )
  )
    throw new Error(`UNSUPPORTED_EQUIPMENT: ${item.typeId}`);
  if (
    item
      .getRawLore()
      .some(
        (line) => typeof line !== "string" && (line.translate || line.rawtext)
      )
  )
    throw new Error("UNSUPPORTED_EQUIPMENT: translated lore");
  const properties: SavedItem["properties"] = {};
  for (const key of item.getDynamicPropertyIds()) {
    const value = item.getDynamicProperty(key);
    if (value !== undefined) properties[key] = value;
  }
  return {
    type: item.typeId,
    amount: item.amount,
    name: item.nameTag,
    lore: item.getLore(),
    damage: item.getComponent("minecraft:durability")?.damage,
    enchantments:
      item
        .getComponent("minecraft:enchantable")
        ?.getEnchantments()
        .map((e) => ({ type: e.type.id, level: e.level })) ?? [],
    keep: item.keepOnDeath,
    lock: item.lockMode,
    place: item.getCanPlaceOn(),
    destroy: item.getCanDestroy(),
    properties,
  };
}
function decode(saved: SavedItem): ItemStack {
  const item = new ItemStack(saved.type, saved.amount);
  item.nameTag = saved.name;
  item.setLore(saved.lore);
  item.keepOnDeath = saved.keep;
  item.lockMode = saved.lock;
  item.setCanPlaceOn(saved.place);
  item.setCanDestroy(saved.destroy);
  const durability = item.getComponent("minecraft:durability");
  if (durability && saved.damage !== undefined)
    durability.damage = saved.damage;
  for (const [key, value] of Object.entries(saved.properties))
    item.setDynamicProperty(key, value);
  const enchantable = item.getComponent("minecraft:enchantable");
  for (const e of saved.enchantments) {
    const type = EnchantmentTypes.get(e.type);
    if (!type || !enchantable)
      throw new Error("UNSUPPORTED_EQUIPMENT_ENCHANTMENT");
    enchantable.addEnchantment({ type, level: e.level });
  }
  return item;
}
/** skipShield leaves out an offhand shield, whose banner data this codec
 * cannot read; a checkpoint then keeps the rest of the gear. */
export function captureEquipment(
  p: Player,
  skipShield = false
): SavedEquipment {
  const component = p.getComponent("minecraft:equippable");
  if (!component) throw new Error("EQUIPMENT_UNAVAILABLE");
  const saved: SavedEquipment = { selected: p.selectedSlotIndex, slots: {} };
  for (const slot of slots) {
    const item = component.getEquipment(slot);
    if (
      skipShield &&
      slot === EquipmentSlot.Offhand &&
      item?.typeId === "minecraft:shield"
    )
      continue;
    if (item) {
      const encoded = encode(item);
      decode(encoded);
      saved.slots[slot] = encoded;
    }
  }
  return saved;
}
export function restoreEquipment(p: Player, saved: SavedEquipment): void {
  const component = p.getComponent("minecraft:equippable");
  if (!component) throw new Error("EQUIPMENT_UNAVAILABLE");
  const decoded = slots.map(
    (slot) =>
      [
        slot,
        saved.slots[slot] ? decode(saved.slots[slot]!) : undefined,
      ] as const
  );
  p.selectedSlotIndex = saved.selected;
  for (const [slot, item] of decoded)
    if (!component.setEquipment(slot, item))
      throw new Error("EQUIPMENT_RESTORE_FAILED");
}
