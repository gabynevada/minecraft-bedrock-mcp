import { expect, test, describe } from "bun:test";
import { inflateSync } from "node:zlib";
import { encodePng, crc32 } from "../src/utils/render/png.js";
import { Canvas, shade, type RGB } from "../src/utils/render/canvas.js";
import {
  blockColor,
  blockShape,
  isTranslucent,
} from "../src/utils/render/block-style.js";
import {
  renderTerrainViews,
  renderVoxelViews,
  entityKind,
  facingName,
} from "../src/utils/render/views.js";

import {
  renderVolume,
  type VoxelCell,
} from "../src/utils/render/volume-ascii.js";

test("long thin full-resolution volumes keep isometric images bounded", () => {
  const images = renderVoxelViews({
    origin: { x: 0, y: 64, z: 0 },
    size: [32768, 1, 1],
    cells: [
      { x: 0, y: 64, z: 0, block: "minecraft:stone" },
      { x: 32767, y: 64, z: 0, block: "minecraft:stone" },
    ],
    views: ["iso"],
  });
  expect(images[0]!.width).toBeLessThanOrEqual(1200);
  expect(images[0]!.height).toBeLessThanOrEqual(1200);
});

test("unread voxels remain visible and cannot establish architectural openings", () => {
  const origin = { x: 0, y: 64, z: 0 };
  const size: [number, number, number] = [3, 3, 3];
  const cells = [{ ...origin, block: "minecraft:bricks" }];
  const unknown = [{ x: 1, y: 65, z: 1 }];
  const views = ["iso", "top", "north"] as const;
  const known = renderVoxelViews({ origin, size, cells, views });
  const unread = renderVoxelViews({ origin, size, cells, views, unknown });
  for (let i = 0; i < known.length; i++) {
    expect(unread[i]!.title).toContain("UNKNOWN=MAGENTA");
    expect(Buffer.from(unread[i]!.png).equals(Buffer.from(known[i]!.png))).toBe(
      false
    );
    const px = decodePng(unread[i]!.png);
    expect(
      countPx(px, (c) => c[0] > 100 && c[2] > 90 && c[1] < 80)
    ).toBeGreaterThan(5);
  }
  const text = renderVolume({
    origin,
    size,
    cells,
    unknown,
    includePlans: true,
  });
  expect(text.summary).toContain("unread");
  expect(text.openings).toEqual([]);
  expect(text.plans).toContain("!=unread");
});

test("terrain candidate labels change the image without changing source cells", () => {
  const columns = [{ x: 0, z: 0, y: 64, blockName: "minecraft:grass_block" }];
  const input = {
    bounds: { x: 0, z: 0, x2: 0, z2: 0 },
    columns,
    views: ["top"] as const,
  };
  const plain = renderTerrainViews(input)[0]!;
  const labelled = renderTerrainViews({
    ...input,
    regions: [{ label: "A1", x0: 0, z0: 0, x1: 0, z1: 0 }],
  })[0]!;
  expect(Buffer.from(plain.png).equals(Buffer.from(labelled.png))).toBe(false);
  expect(columns[0]!.blockName).toBe("minecraft:grass_block");
});

test("factual plans retain unread cells outside the known structure extent", () => {
  const text = renderVolume({
    origin: { x: 0, y: 64, z: 0 },
    size: [9, 1, 1],
    cells: [{ x: 0, y: 64, z: 0, block: "minecraft:bricks" }],
    unknown: [{ x: 8, y: 64, z: 0 }],
    includeAnalysis: false,
    includePlans: true,
  });
  expect(
    text.plans
      .split("\n")
      .some(
        (line) =>
          line.includes("#") &&
          line.includes("!") &&
          !line.startsWith("legend:")
      )
  ).toBe(true);
});

/** Decode the PNGs our encoder writes (8-bit RGB, filter 0 or 2 rows). */
function decodePng(png: Uint8Array): {
  width: number;
  height: number;
  px: (x: number, y: number) => RGB;
} {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  expect([...png.subarray(0, 8)]).toEqual(sig);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let off = 8;
  let width = 0;
  let height = 0;
  const idat: Uint8Array[] = [];
  while (off < png.length) {
    const len = view.getUint32(off);
    const type = String.fromCharCode(...png.subarray(off + 4, off + 8));
    const body = png.subarray(off + 8, off + 8 + len);
    const crc = view.getUint32(off + 8 + len);
    expect(crc).toBe(crc32(png.subarray(off + 4, off + 8 + len)));
    if (type === "IHDR") {
      width = new DataView(body.buffer, body.byteOffset).getUint32(0);
      height = new DataView(body.buffer, body.byteOffset).getUint32(4);
      expect(body[8]).toBe(8);
      expect(body[9]).toBe(2);
    }
    if (type === "IDAT") idat.push(body);
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 3;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const v = raw[y * (stride + 1) + 1 + i]!;
      const above = filter === 2 && y ? rgb[(y - 1) * stride + i]! : 0;
      rgb[y * stride + i] = (v + above) & 0xff;
    }
  }
  return {
    width,
    height,
    px: (x, y) => {
      const i = (y * width + x) * 3;
      return [rgb[i]!, rgb[i + 1]!, rgb[i + 2]!];
    },
  };
}

/** Count pixels matching a predicate. */
function countPx(
  img: ReturnType<typeof decodePng>,
  pred: (c: RGB) => boolean
): number {
  let n = 0;
  for (let y = 0; y < img.height; y++)
    for (let x = 0; x < img.width; x++) if (pred(img.px(x, y))) n++;
  return n;
}

const near = (c: RGB, t: RGB, tol = 40) =>
  Math.abs(c[0] - t[0]) + Math.abs(c[1] - t[1]) + Math.abs(c[2] - t[2]) <= tol;

describe("png encoder", () => {
  test("round-trips pixels with valid chunk CRCs", () => {
    const w = 7;
    const h = 5;
    const rgb = new Uint8Array(w * h * 3);
    for (let i = 0; i < rgb.length; i++) rgb[i] = (i * 37) & 0xff;
    const img = decodePng(encodePng(w, h, rgb));
    expect(img.width).toBe(w);
    expect(img.height).toBe(h);
    expect(img.px(3, 2)).toEqual([
      rgb[(2 * w + 3) * 3]!,
      rgb[(2 * w + 3) * 3 + 1]!,
      rgb[(2 * w + 3) * 3 + 2]!,
    ]);
  });

  test("rejects a buffer of the wrong size", () => {
    expect(() => encodePng(2, 2, new Uint8Array(5))).toThrow();
  });
});

describe("canvas", () => {
  test("polygons sharing an edge tile without gaps or overlap", () => {
    const cv = new Canvas(20, 20, [0, 0, 0]);
    // Two triangles forming a square, each blended at 50% white.
    cv.fillPolygon(
      [
        [2, 2],
        [18, 2],
        [2, 18],
      ],
      [255, 255, 255],
      0.5
    );
    cv.fillPolygon(
      [
        [18, 2],
        [18, 18],
        [2, 18],
      ],
      [255, 255, 255],
      0.5
    );
    for (let y = 2; y < 18; y++)
      for (let x = 2; x < 18; x++) expect(cv.get(x, y)[0]).toBe(128);
    expect(cv.get(1, 1)[0]).toBe(0);
  });

  test("text draws glyph pixels", () => {
    const cv = new Canvas(40, 10, [0, 0, 0]);
    cv.text(1, 1, "N-12", [255, 0, 0]);
    let lit = 0;
    for (let y = 0; y < 10; y++)
      for (let x = 0; x < 40; x++) if (cv.get(x, y)[0] === 255) lit++;
    expect(lit).toBeGreaterThan(20);
  });
});

describe("block style", () => {
  test("family rules resolve colors", () => {
    expect(blockColor("minecraft:light_blue_wool")).not.toEqual(
      blockColor("minecraft:blue_wool")
    );
    expect(blockColor("minecraft:oak_stairs")).toEqual(
      blockColor("minecraft:oak_planks")
    );
    expect(blockColor("minecraft:stone_brick_stairs")).toEqual(
      blockColor("minecraft:stone_bricks")
    );
    expect(blockColor("minecraft:red_sand")).toEqual([190, 102, 33]);
    // Doors are darkened so a doorway reads against same-wood walls.
    const door = blockColor("minecraft:spruce_door");
    const planks = blockColor("minecraft:spruce_planks");
    expect(door[0]).toBeLessThan(planks[0]);
    // Unknown ids get a stable color.
    expect(blockColor("minecraft:made_up_block")).toEqual(
      blockColor("made_up_block")
    );
  });

  test("shapes and translucency", () => {
    expect(
      blockShape("minecraft:oak_slab", { "minecraft:vertical_half": "top" })
    ).toBe("slab_top");
    expect(blockShape("minecraft:oak_slab", {})).toBe("slab_bottom");
    expect(blockShape("minecraft:torch")).toBe("plant");
    expect(blockShape("minecraft:oak_fence")).toBe("post");
    expect(blockShape("minecraft:oak_fence_gate")).toBe("cube");
    expect(blockShape("minecraft:sea_lantern")).toBe("cube");
    expect(blockShape("minecraft:white_carpet")).toBe("flat");
    expect(blockShape("minecraft:air")).toBe("none");
    expect(isTranslucent("minecraft:glass_pane")).toBe(true);
    expect(isTranslucent("minecraft:tinted_glass")).toBe(false);
  });
});

describe("views", () => {
  test("entity kinds and facing names", () => {
    expect(entityKind("minecraft:zombie")).toBe("hostile");
    expect(entityKind("minecraft:cow")).toBe("passive");
    expect(entityKind("minecraft:item")).toBe("item");
    expect(entityKind("minecraft:player")).toBe("player");
    expect(facingName(0)).toBe("S");
    expect(facingName(180)).toBe("N");
    expect(facingName(-90)).toBe("E");
    expect(facingName(90)).toBe("W");
  });

  test("terrain top view colors water blue and marks the player", () => {
    const columns = [];
    for (let x = 0; x < 10; x++)
      for (let z = 0; z < 10; z++)
        columns.push({
          x,
          z,
          y: 64,
          blockName: x < 5 ? "minecraft:water" : "minecraft:grass_block",
        });
    const [img] = renderTerrainViews({
      bounds: { x: 0, z: 0, x2: 9, z2: 9 },
      columns,
      views: ["top"],
      player: { x: 7.5, y: 65, z: 5.5, yaw: 180 },
    });
    const d = decodePng(img!.png);
    expect(countPx(d, (c) => near(c, blockColor("water")))).toBeGreaterThan(
      1000
    );
    expect(countPx(d, (c) => near(c, [255, 255, 255], 0))).toBeGreaterThan(20);
  });

  test("terrain top view shades water by depth", () => {
    const col = (x: number, depth: number) => ({
      x,
      z: 0,
      y: 64,
      blockName: "minecraft:water",
      groundY: 64 - depth,
      groundBlock: "minecraft:sand",
    });
    const [img] = renderTerrainViews({
      bounds: { x: 0, z: 0, x2: 1, z2: 0 },
      columns: [col(0, 1), col(1, 5)],
      views: ["top"],
    });
    const d = decodePng(img!.png);
    const water = blockColor("water");
    const shallow = shade(water, 1.02); // 1.12 - 0.1 * 1
    const deep = shade(water, 0.62); // 1.12 - 0.1 * 5
    expect(countPx(d, (c) => near(c, shallow, 3))).toBeGreaterThan(100);
    expect(countPx(d, (c) => near(c, deep, 3))).toBeGreaterThan(100);
  });

  test("terrain iso draws water over its floor and canopies above ground", () => {
    const imgs = renderTerrainViews({
      bounds: { x: 0, z: 0, x2: 1, z2: 0 },
      columns: [
        {
          x: 0,
          z: 0,
          y: 64,
          blockName: "minecraft:water",
          groundY: 62,
          groundBlock: "minecraft:sand",
        },
        {
          x: 1,
          z: 0,
          y: 70,
          blockName: "minecraft:oak_leaves",
          groundY: 64,
          groundBlock: "minecraft:grass_block",
        },
      ],
      views: ["iso"],
    });
    const d = decodePng(imgs[0]!.png);
    // Sand floor shows through the translucent water.
    expect(
      countPx(d, (c) => near(c, blockColor("sand"), 120) && c[2] > 150)
    ).toBeGreaterThan(0);
    expect(
      countPx(d, (c) => near(c, blockColor("oak_leaves"), 30))
    ).toBeGreaterThan(20);
  });

  test("terrain iso renders every requested view", () => {
    const columns = [{ x: 0, z: 0, y: 70, blockName: "minecraft:stone" }];
    const imgs = renderTerrainViews({
      bounds: { x: 0, z: 0, x2: 0, z2: 0 },
      columns,
      views: ["top", "iso_nw"],
    });
    expect(imgs.map((i) => i.title)).toEqual([
      "TOP-DOWN  Y 70-70",
      "TERRAIN ISO FROM NW",
    ]);
  });

  const stack = [
    { x: 0, y: 64, z: 0, block: "minecraft:stone" },
    { x: 0, y: 65, z: 0, block: "minecraft:gold_block" },
  ];

  test("iso shows block colors; cut_y removes what's above", () => {
    const full = decodePng(
      renderVoxelViews({
        origin: { x: 0, y: 64, z: 0 },
        size: [1, 2, 1],
        cells: stack,
        views: ["iso"],
      })[0]!.png
    );
    const gold = (c: RGB) => near(c, blockColor("gold_block"), 60);
    expect(countPx(full, gold)).toBeGreaterThan(50);

    const cut = renderVoxelViews({
      origin: { x: 0, y: 64, z: 0 },
      size: [1, 2, 1],
      cells: stack,
      views: ["iso"],
      cutY: 64,
    })[0]!;
    expect(cut.title).toContain("CUT Y<=64");
    expect(countPx(decodePng(cut.png), gold)).toBe(0);
  });

  test("elevations mirror correctly: north view flips east/west", () => {
    // Gold at the west end (x=0), stone at the east end (x=3).
    const cells = [
      { x: 0, y: 64, z: 0, block: "minecraft:gold_block" },
      { x: 3, y: 64, z: 0, block: "minecraft:stone" },
    ];
    const render = (view: "north" | "south") =>
      decodePng(
        renderVoxelViews({
          origin: { x: 0, y: 64, z: 0 },
          size: [4, 1, 1],
          cells,
          views: [view],
        })[0]!.png
      );
    const goldX = (img: ReturnType<typeof decodePng>) => {
      for (let y = 0; y < img.height; y++)
        for (let x = 0; x < img.width; x++)
          if (near(img.px(x, y), blockColor("gold_block"), 10)) return x;
      return -1;
    };
    const stoneX = (img: ReturnType<typeof decodePng>) => {
      for (let y = 0; y < img.height; y++)
        for (let x = 0; x < img.width; x++)
          if (near(img.px(x, y), blockColor("stone"), 6)) return x;
      return -1;
    };
    const south = render("south"); // looking north: east on the right
    const north = render("north"); // looking south: west on the right
    expect(goldX(south)).toBeLessThan(stoneX(south));
    expect(goldX(north)).toBeGreaterThan(stoneX(north));
  });

  test("top view with a cut becomes a labelled floor plan", () => {
    const [img] = renderVoxelViews({
      origin: { x: 10, y: 64, z: 20 },
      size: [1, 2, 1],
      cells: stack.map((c) => ({ ...c, x: 10, z: 20 })),
      views: ["top"],
      cutY: 64,
    });
    expect(img!.title).toBe("PLAN  CUT Y<=64");
    const d = decodePng(img!.png);
    // Only stone visible from above once the gold is cut away.
    expect(countPx(d, (c) => near(c, blockColor("gold_block"), 60))).toBe(0);
  });
});

describe("volume structure interpretation", () => {
  function house(): VoxelCell[] {
    const cells = new Map<string, VoxelCell>();
    const put = (x: number, y: number, z: number, block = "oak_planks") =>
      cells.set(`${x},${y},${z}`, { x, y, z, block: `minecraft:${block}` });
    for (let x = 0; x <= 8; x++)
      for (let z = 0; z <= 6; z++) {
        put(x, -61, z, "cobblestone");
        if (x === 0 || x === 8 || z === 0 || z === 6)
          for (let y = -60; y <= -57; y++) put(x, y, z);
      }
    for (const [x, z] of [
      [2, 0],
      [6, 0],
      [2, 6],
      [6, 6],
      [0, 3],
      [8, 3],
    ])
      for (const y of [-59, -58]) put(x!, y, z!, "glass_pane");
    for (const y of [-60, -59]) put(4, y, 6, "wooden_door");
    for (let i = 0; i <= 3; i++) {
      for (let x = -1; x <= 9; x++) {
        put(x, -56 + i, i - 1, "dark_oak_stairs");
        put(x, -56 + i, 7 - i, "dark_oak_stairs");
      }
      if (i < 3)
        for (let z = i; z <= 6 - i; z++) {
          put(0, -56 + i, z);
          put(8, -56 + i, z);
        }
    }
    for (let x = -1; x <= 9; x++) put(x, -53, 3, "dark_oak_slab");
    return [...cells.values()];
  }

  test("bounds-only rendering skips architectural analysis and ASCII work", () => {
    const input = {
      origin: { x: -3, y: -61, z: -4 },
      size: [15, 14, 15] as [number, number, number],
      cells: house(),
    };
    const full = renderVolume(input);
    const compact = renderVolume({
      ...input,
      includeAnalysis: false,
      includeSection: false,
      includePlans: false,
    });
    expect(compact.summary).toBe("");
    expect(compact.section).toBe("");
    expect(compact.plans).toBe("");
    expect(compact.openings).toEqual([]);
    expect(compact.bbox).toEqual(full.bbox);
    expect(compact.clipped).toEqual(full.clipped);
    expect(compact.nextScan).toEqual(full.nextScan);
    expect(compact.boundsWarning).toContain("touch the scan boundary");
    expect(compact.boundsWarning).not.toContain("openings");
  });

  test("finds all wall windows and the door below overhanging gable eaves", () => {
    const result = renderVolume({
      origin: { x: -2, y: -62, z: -3 },
      size: [13, 12, 13],
      cells: house(),
    });
    const windows = result.openings.filter((o) => o.kind === "window");
    expect(windows).toHaveLength(6);
    expect(windows.map((o) => o.face).sort()).toEqual([
      "E",
      "N",
      "N",
      "S",
      "S",
      "W",
    ]);
    expect(windows.every((o) => o.box.y0 === -59 && o.box.y1 === -58)).toBe(
      true
    );
    expect(result.openings.filter((o) => o.kind === "door")).toEqual([
      {
        face: "S",
        kind: "door",
        size: "1×2×1",
        box: { x0: 4, y0: -60, z0: 6, x1: 4, y1: -59, z1: 6 },
      },
    ]);
    expect(result.summary).toContain("glass:12  doors:2");
    expect(result.clipped).toEqual([]);
  });

  function assertValidNext(result: ReturnType<typeof renderVolume>) {
    const next = result.nextScan;
    expect(next).not.toBeNull();
    if (!next) throw new Error("Expected an expanding scan suggestion");
    expect(next.y - next.down).toBeGreaterThanOrEqual(-64);
    expect(next.y + next.up).toBeLessThanOrEqual(319);
    expect(next.radius).toBeGreaterThanOrEqual(2);
    expect(next.radius).toBeLessThanOrEqual(24);
    expect(next.up).toBeGreaterThanOrEqual(1);
    expect(next.up).toBeLessThanOrEqual(40);
    expect(next.down).toBeGreaterThanOrEqual(0);
    expect(next.down).toBeLessThanOrEqual(40);
    const coarse = next.coarse ?? 1;
    expect(coarse).toBeGreaterThanOrEqual(1);
    expect(coarse).toBeLessThanOrEqual(4);
    expect(
      Math.ceil((next.radius * 2 + 1) / coarse) ** 2 *
        Math.ceil((next.up + next.down + 1) / coarse)
    ).toBeLessThanOrEqual(8000);
    return next;
  }

  test("floor-clipped house recovery stays above bedrock", () => {
    const result = renderVolume({
      origin: { x: -3, y: -61, z: -4 },
      size: [15, 14, 15],
      cells: house(),
    });
    const next = assertValidNext(result);
    expect(result.clipped).toContain("floor");
    expect(next.y - next.down).toBe(-64);
  });

  test("recovery near the world ceiling remains executable", () => {
    const result = renderVolume({
      origin: { x: -3, y: 310, z: -3 },
      size: [7, 7, 7],
      cells: [{ x: 0, y: 316, z: 0, block: "oak_planks" }],
    });
    const next = assertValidNext(result);
    expect(next.y + next.up).toBe(319);
  });

  test("expanded volume selects a stride that satisfies the cell budget", () => {
    const result = renderVolume({
      origin: { x: 0, y: 60, z: 0 },
      size: [19, 20, 19],
      cells: [
        { x: 0, y: 60, z: 0, block: "oak_planks" },
        { x: 18, y: 79, z: 18, block: "oak_planks" },
      ],
    });
    const next = assertValidNext(result);
    expect(next.coarse).toBeGreaterThan(1);
    expect(result.summary).toContain(`coarse=${next.coarse}`);
    expect(next.x - next.radius).toBeLessThan(0);
    expect(next.x + next.radius).toBeGreaterThan(18);
  });

  test.each([-64, 319])(
    "suppresses a vertical retry blocked by world boundary %s",
    (y) => {
      const atFloor = y === -64;
      const result = renderVolume({
        origin: { x: -2, y: atFloor ? y : y - 4, z: -2 },
        size: [5, 5, 5],
        cells: [{ x: 0, y, z: 0, block: "oak_planks" }],
      });
      expect(result.nextScan).toBeNull();
      expect(result.summary).not.toContain("Next:");
      expect(result.summary).toContain("world/tool limits");
    }
  );

  test("suppresses a retry already at the horizontal and vertical caps", () => {
    const result = renderVolume({
      origin: { x: 0, y: 0, z: 0 },
      size: [13, 21, 13],
      scale: 4,
      cells: [
        { x: 0, y: 0, z: 0, block: "oak_planks" },
        { x: 48, y: 80, z: 48, block: "oak_planks" },
      ],
    });
    expect(result.nextScan).toBeNull();
    expect(result.summary).not.toContain("Next:");
  });
});

test("terrain models are drawn above negative-Y ground columns", () => {
  const columns = Array.from({ length: 25 }, (_, i) => ({
    x: i % 5,
    z: Math.floor(i / 5),
    y: -61,
    blockName: "minecraft:grass_block",
  }));
  const [img] = renderTerrainViews({
    bounds: { x: 0, z: 0, x2: 4, z2: 4 },
    columns,
    views: ["iso"],
    entities: [
      {
        typeId: "minecraft:player",
        x: 2.5,
        y: -60,
        z: 2.5,
        visual: { equipment: { head: "minecraft:diamond_helmet" } },
      },
    ],
  });
  expect(
    countPx(decodePng(img!.png), (c) => c[1] > 150 && c[2] > 150 && c[0] < 100)
  ).toBeGreaterThan(10);
});

test("a cut below the shown box leaves an empty picture", () => {
  const input = {
    origin: { x: 0, y: 64, z: 0 },
    size: [2, 2, 2] as [number, number, number],
    cells: [{ x: 0, y: 64, z: 0, block: "minecraft:gold_block" }],
  };
  const views = ["iso", "top", "north"] as const;
  const [low, lowest] = [63, 40].map((cutY) =>
    renderVoxelViews({ ...input, views, cutY })
  );
  for (const [i, image] of lowest!.entries()) {
    expect(image.title).toContain("CUT Y<=40");
    expect([image.width, image.height]).toEqual([
      low![i]!.width,
      low![i]!.height,
    ]);
    const gold = blockColor("gold_block");
    expect(countPx(decodePng(image.png), (c) => near(c, gold))).toBe(0);
  }
});

test("block names that JavaScript objects also have get ordinary colors", () => {
  for (const id of ["constructor", "toString", "__proto__", "valueOf"])
    for (const channel of blockColor(`minecraft:${id}`))
      expect(Number.isInteger(channel)).toBe(true);
});

test("packed snapshots preserve cells, cutaways, entities and unknowns for each perspective", () => {
  const origin = { x: -4, y: 61, z: 20 };
  const palette = [
    { block: "minecraft:air", states: {} },
    { block: "minecraft:oak_slab", states: { top_slot_bit: true } },
    { block: "minecraft:glass", states: {} },
    { block: "minecraft:bricks", states: {} },
  ];
  const indices = Uint16Array.from([1, 2, 3, 4, 0, 4, 2, 1, 4, 4, 3, 0]);
  const size: [number, number, number] = [3, 2, 2];
  const cells: VoxelCell[] = [],
    unknown = [];
  for (const [i, index] of indices.entries()) {
    const point = {
      x: origin.x + (i % 3),
      y: origin.y + Math.floor(i / 6),
      z: origin.z + (Math.floor(i / 3) % 2),
    };
    if (!index) unknown.push(point);
    else if (index !== 1) cells.push({ ...point, ...palette[index - 1]! });
  }
  const packed = { indices, palette };
  const options = {
    origin,
    size,
    entities: [{ ...origin, typeId: "minecraft:pig" }],
    player: { ...origin, yaw: 20 },
  };
  const views = [
    "top",
    "iso_se",
    "iso_sw",
    "iso_ne",
    "iso_nw",
    "north",
    "south",
    "east",
    "west",
  ] as const;
  for (const extra of [
    {},
    { cutY: 61 },
    { crop: { x0: -4, x1: -3, y0: 61, y1: 62, z0: 20, z1: 21 } },
  ]) {
    const images = renderVoxelViews({ ...options, ...extra, packed, views });
    for (const [i, view] of views.entries()) {
      const [expected] = renderVoxelViews({
        ...options,
        ...extra,
        cells,
        unknown,
        views: [view],
      });
      expect(images[i]!.title).toBe(expected!.title);
      expect(
        Buffer.from(images[i]!.png).equals(Buffer.from(expected!.png))
      ).toBe(true);
    }
  }
  expect(renderVolume({ ...options, packed })).toEqual(
    renderVolume({ ...options, cells, unknown })
  );
});
