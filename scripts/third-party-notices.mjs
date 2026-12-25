// Generate notices from the installed runtime dependency graph, preserving texts,
// and from Bun, whose runtime is part of the compiled bridge.
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const visited = new Map();
function locate(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json")))
      return realpathSync(candidate);
    if (dirname(dir) === dir) return null;
  }
}
function visit(name, from, optional = false) {
  const dir = locate(name, from);
  if (!dir) {
    if (optional) return;
    throw new Error(`Missing installed dependency: ${name}`);
  }
  if (visited.has(dir)) return;
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const files = readdirSync(dir).filter((f) =>
    /^(licen[sc]e|copying|notice)(\.|$)/i.test(f)
  );
  if (!files.length)
    throw new Error(`No license text found for ${pkg.name}@${pkg.version}`);
  visited.set(dir, {
    pkg,
    texts: files.map((f) => ({
      file: f,
      text: readFileSync(join(dir, f), "utf8"),
    })),
  });
  for (const dep of Object.keys(pkg.dependencies ?? {})) visit(dep, dir);
  for (const dep of Object.keys(pkg.optionalDependencies ?? {}))
    visit(dep, dir, true);
  for (const dep of Object.keys(pkg.peerDependencies ?? {}))
    visit(dep, dir, pkg.peerDependenciesMeta?.[dep]?.optional === true);
}
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
for (const dep of Object.keys(pkg.dependencies)) visit(dep, root);
const rows = [...visited.values()].sort((a, b) =>
  `${a.pkg.name}@${a.pkg.version}`.localeCompare(
    `${b.pkg.name}@${b.pkg.version}`
  )
);
// The executable contains the Bun that compiles it, so the texts must be its own.
const bunLicense = join(
  import.meta.dirname,
  "licenses",
  `bun-${Bun.version}.md`
);
if (!existsSync(bunLicense))
  throw new Error(
    `No license texts for Bun ${Bun.version}. Add LICENSE.md of its release as scripts/licenses/bun-${Bun.version}.md, and remove the old one.`
  );
const output = [
  "# Third-party runtime notices",
  "",
  "Generated from installed dependencies. Each component retains its own license.",
  "",
];
for (const { pkg: dep, texts } of rows) {
  output.push(
    `## ${dep.name}@${dep.version}`,
    "",
    `License: ${typeof dep.license === "string" ? dep.license : JSON.stringify(dep.license)}`,
    ""
  );
  for (const { file, text } of texts)
    output.push(`### ${file}`, "", "````text", text.trimEnd(), "````", "");
}
output.push(
  `## Bun ${Bun.version}`,
  "",
  "License: MIT, with components under other licenses",
  "",
  "The compiled bridge, in the release archives and the Docker image, contains the",
  "Bun runtime. Bun statically links JavaScriptCore and WebKit (LGPL-2) and TinyCC",
  "(LGPL-2.1). Their source is at <https://github.com/oven-sh/webkit> and",
  "<https://github.com/tinycc/tinycc>. To use a modified version of them, build Bun",
  "with it as described below, and run `bun run build` in the source of the bridge",
  "(<https://github.com/gabynevada/minecraft-bedrock-mcp>) with that Bun.",
  ""
);
for (const [title, file] of [
  ["LICENSE.md", bunLicense],
  [
    "GNU Library General Public License 2 (JavaScriptCore, WebKit)",
    join(import.meta.dirname, "licenses", "lgpl-2.0.txt"),
  ],
  [
    "GNU Lesser General Public License 2.1 (TinyCC)",
    join(import.meta.dirname, "licenses", "lgpl-2.1.txt"),
  ],
])
  output.push(
    `### ${title}`,
    "",
    "````text",
    readFileSync(file, "utf8").trimEnd(),
    "````",
    ""
  );
writeFileSync(
  resolve(process.argv[2] ?? join(root, "THIRD_PARTY_NOTICES.md")),
  output.join("\n")
);
console.log(
  `Included license texts for ${rows.length} runtime packages and Bun ${Bun.version}.`
);
