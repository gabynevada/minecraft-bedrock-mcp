import { expect, test } from "bun:test";
import {
  entityModel,
  entityIsoBoxes,
} from "../src/utils/render/entity-model.js";
import {
  renderFirstPerson,
  type FirstPersonInput,
} from "../src/utils/render/first-person.js";
import { renderIso } from "../src/utils/render/iso-image.js";
import type { SceneEntity } from "../src/utils/render/views.js";
const player: SceneEntity = {
  id: "p",
  typeId: "minecraft:player",
  x: 0,
  y: 0,
  z: 4,
};
function view(
  entities: SceneEntity[],
  wall: "none" | "full" | "low" = "none",
  extra: Partial<FirstPersonInput> = {}
) {
  const width = 96,
    height = 54,
    rays: number[] = [];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      rays.push(
        ...(wall === "full" || (wall === "low" && y >= height / 2)
          ? [1, 3, 0, 0, 2, 20]
          : [0, 0, 0, 0, 0, 0])
      );
  return renderFirstPerson({
    eye: { x: 0, y: 1.62, z: 0 },
    yaw: 0,
    pitch: 0,
    tanX: 1,
    tanY: height / width,
    maxDistance: 64,
    frame: { width, height, palette: ["minecraft:stone"], rays },
    title: "TEST",
    entities,
    ...extra,
  });
}
test("low wall exposes a head; full wall hides geometry and its label", () => {
  const low = view([player], "low"),
    full = view([player], "full");
  expect(low.visible.map((v) => v.entity.id)).toEqual(["p"]);
  expect(full.visible).toHaveLength(0);
  expect(full.hidden).toHaveLength(1);
  expect(full.image.png).toEqual(view([], "full").image.png);
  expect(low.image.png).not.toEqual(view([], "low").image.png);
});
test("entities occlude each other regardless of input order", () => {
  const far = { ...player, id: "far", z: 8 };
  for (const entities of [
    [far, player],
    [player, far],
  ])
    expect(view(entities).visible.map((v) => v.entity.id)).toEqual(["p"]);
  expect(view([far, player]).image.png).toEqual(view([player, far]).image.png);
});
test("only geometry in the frustum and range is returned, including edge overlap", () => {
  expect(view([{ ...player, z: -4 }]).visible).toHaveLength(0);
  expect(view([{ ...player, z: 70 }]).visible).toHaveLength(0);
  expect(view([{ ...player, x: 4.15 }]).visible).toHaveLength(1);
  expect(view([{ ...player, x: 6 }]).visible).toHaveLength(0);
});
test("armor, held sword and facing change rendered pixels; unsupported skin stays generic", () => {
  const equipped = {
    ...player,
    visual: {
      yaw: 180,
      equipment: {
        head: "minecraft:diamond_helmet",
        mainhand: "minecraft:iron_sword",
      },
    },
  };
  expect(view([equipped]).image.png).not.toEqual(view([player]).image.png);
  expect(
    view([{ ...equipped, visual: { ...equipped.visual, yaw: 90 } }]).image.png
  ).not.toEqual(view([equipped]).image.png);
  expect(entityModel(equipped).generic).toBe(true);
});
test("common mobs have distinct silhouettes, babies scale and sheep use observed wool color", () => {
  const model = (typeId: string, visual: SceneEntity["visual"] = {}) =>
    entityModel({ ...player, typeId: `minecraft:${typeId}`, visual });
  expect(model("spider").parts).toHaveLength(12);
  expect(model("creeper").height).toBeGreaterThan(model("spider").height);
  expect(model("sheep", { baby: true }).height).toBe(model("sheep").height / 2);
  expect(model("sheep", { height: 0.65 }).height).toBe(0.65);
  expect(model("sheep", { color: 14 }).parts[0]!.color).toEqual([176, 46, 38]);
  expect(
    model("sheep", { color: 14, sheared: true }).parts[0]!.color
  ).not.toEqual([176, 46, 38]);
  expect(model("custom_mob").generic).toBe(true);
});
test("isometric models use the same parts and honor non-cardinal facing", () => {
  const boxes = entityIsoBoxes({ ...player, visual: { yaw: 45 } });
  expect(boxes.length).toBeGreaterThan(6);
  const image = renderIso({ boxes, camera: "se", title: "MODEL" });
  expect(image.png).not.toEqual(
    renderIso({ boxes: entityIsoBoxes(player), camera: "se", title: "MODEL" })
      .png
  );
});
