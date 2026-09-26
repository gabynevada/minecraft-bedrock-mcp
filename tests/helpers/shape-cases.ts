/** Small valid examples shared by fake-world and real-Bedrock regressions. */
export function shapeCases(
  x = 80,
  y = -58,
  z = 40
): Array<{ shape: string; params: Record<string, unknown>; centerX: number }> {
  const entries: Array<[string, Record<string, unknown>]> = [
    ["cube", { x1: x - 2, y1: y, z1: z - 2, x2: x + 2, y2: y + 2, z2: z + 2 }],
    [
      "line",
      {
        x1: x + 12 - 2,
        y1: y,
        z1: z - 2,
        x2: x + 12 + 2,
        y2: y + 2,
        z2: z + 2,
      },
    ],
    ["sphere", { radius: 2 }],
    ["cylinder", { radius: 2, height: 4 }],
    ["ellipsoid", { radiusX: 2, radiusY: 2, radiusZ: 3 }],
    ["torus", { majorRadius: 3, minorRadius: 1 }],
    ["helix", { radius: 2, height: 5, turns: 2 }],
    [
      "bezier",
      {
        startX: x + 84 - 2,
        startY: y,
        startZ: z,
        endX: x + 84 + 2,
        endY: y,
        endZ: z,
        controlPoints: [{ x: x + 84, y: y + 4, z }],
      },
    ],
    ["paraboloid", { radius: 3, height: 4 }],
    ["hyperboloid", { baseRadius: 3, waistRadius: 1, height: 4 }],
  ];
  return entries.map(([shape, params], i) => ({
    shape,
    centerX: x + i * 12,
    params: {
      ...(!["cube", "line", "bezier"].includes(shape)
        ? { centerX: x + i * 12, centerY: y, centerZ: z }
        : {}),
      ...params,
      material: "gold_block",
    },
  }));
}
