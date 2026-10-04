/** Run separately from tool-performance.ts to avoid competing for host CPU.
 * Uses actual optimizer inputs, tool schemas, and optionally saved PNGs.
 * Compression timings isolate deflate, not the complete image renderer.
 */
import {
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { z } from "zod";
import { BuildShapeTool } from "../../src/tools/advanced/building/build-shape.js";
import { nativeObjectSchema } from "../../src/tools/base/tool.js";
import { BiomeTool } from "../../src/tools/core/biome.js";
import { BlocksTool } from "../../src/tools/core/blocks.js";
import { LookTool } from "../../src/tools/core/look.js";
import { ScanTool } from "../../src/tools/core/scan.js";
import { SchematicTool } from "../../src/tools/core/schematic.js";
import { SchemaToZodConverter } from "../../src/utils/schema-converter.js";
import {
  compileToolInputSchema,
  ToolSchemaCache,
} from "../../src/utils/tool-schema-cache.js";
import {
  optimizeBlocks,
  type Position,
} from "../../src/utils/block-optimizer.js";

const output = process.env["MC_PERF_OUTPUT"] ?? "/tmp/mc-tool-performance";
mkdirSync(output, { recursive: true });
const samples = 5;
function measure<T>(run: () => T) {
  run();
  const times = [];
  let result!: T;
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    result = run();
    times.push(performance.now() - start);
  }
  return { result, times, medianMs: [...times].sort((a, b) => a - b)[2]! };
}
const cases: Array<{ label: string; points: Position[] }> = [
  ...[64, 128, 256].map((n) => ({
    label: `diagonal-${n}`,
    points: Array.from({ length: n }, (_, i) => ({ x: i, y: i - 60, z: i })),
  })),
  {
    label: "axis-line-256",
    points: Array.from({ length: 256 }, (_, i) => ({ x: i, y: 0, z: 0 })),
  },
  {
    label: "solid-cube-4096",
    points: Array.from({ length: 4096 }, (_, i) => ({
      x: i % 16,
      y: Math.floor(i / 16) % 16,
      z: Math.floor(i / 256),
    })),
  },
];
const optimizer = cases.map(({ label, points }) => {
  const measurement = measure(() => optimizeBlocks(points));
  const row = {
    label,
    points: points.length,
    coordinateCombinations: ["x", "y", "z"].reduce(
      (count, axis) =>
        count * new Set(points.map((p) => p[axis as keyof Position])).size,
      1
    ),
    rectangles: measurement.result.rectangles.length,
    times: measurement.times,
    medianMs: measurement.medianMs,
  };
  console.log(JSON.stringify(row));
  return row;
});

// Isolate schema preparation for six representative admin tools. Excludes
// per-request MCP registration/callbacks and network/JSON serialization.
const schemaTools = [
  new BuildShapeTool(),
  new BiomeTool(),
  new BlocksTool(),
  new LookTool(),
  new ScanTool(),
  new SchematicTool(),
];
const schemaCache = new ToolSchemaCache();
schemaTools.forEach((tool) => schemaCache.get(tool));
const schemaRequestsPerSample = 200;
const schemas = ["previous-per-request", "native-first", "cached"].map(
  (mode) => {
    const measurement = measure(() => {
      let compiled = 0;
      for (let i = 0; i < schemaRequestsPerSample; i++) {
        const converter = new SchemaToZodConverter();
        for (const tool of schemaTools) {
          if (mode === "cached") {
            schemaCache.get(tool);
          } else if (mode === "native-first") {
            compileToolInputSchema(tool);
          } else {
            // Previous registration converted even a native tool's fallback.
            const shape = converter.convert(tool.inputSchema);
            if (tool.nativeInputSchema)
              nativeObjectSchema(tool.nativeInputSchema);
            else z.object(shape);
          }
          compiled++;
        }
      }
      return compiled;
    });
    const row = {
      mode,
      tools: schemaTools.map((tool) => tool.name),
      requestsPerSample: schemaRequestsPerSample,
      medianMsPerRequest: measurement.medianMs / schemaRequestsPerSample,
      timesMsPerRequest: measurement.times.map(
        (ms) => ms / schemaRequestsPerSample
      ),
    };
    console.log(JSON.stringify(row));
    return row;
  }
);
const compression = [];
for (const name of existsSync(output)
  ? readdirSync(output).filter((n) => n.endsWith(".png"))
  : []) {
  const png = readFileSync(join(output, name));
  const parts = [];
  for (let offset = 8; offset < png.length;) {
    const size = png.readUInt32BE(offset);
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT")
      parts.push(png.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  const raw = inflateSync(Buffer.concat(parts));
  for (const level of [1, 6, 9]) {
    const measurement = measure(() => deflateSync(raw, { level }));
    if (!inflateSync(measurement.result).equals(raw))
      throw new Error("Compression round trip mismatch");
    const row = {
      image: name,
      level,
      rawBytes: raw.length,
      compressedBytes: measurement.result.length,
      medianMs: measurement.medianMs,
      times: measurement.times,
    };
    compression.push(row);
    console.log(JSON.stringify(row));
  }
}
writeFileSync(
  join(output, "bridge-cpu.json"),
  JSON.stringify(
    {
      recordedAt: new Date().toISOString(),
      host: `${process.platform}/${process.arch}`,
      bun: Bun.version,
      samples,
      optimizer,
      schemas,
      compression,
    },
    null,
    2
  )
);
