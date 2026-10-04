// Generate notices from the installed runtime dependency graph, preserving texts.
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
writeFileSync(
  resolve(process.argv[2] ?? join(root, "THIRD_PARTY_NOTICES.md")),
  output.join("\n")
);
console.log(`Included license texts for ${rows.length} runtime packages.`);
