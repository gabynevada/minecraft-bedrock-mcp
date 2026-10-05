import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  copyFile,
  access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

for (const status of [0, 7]) {
  test(`BDS runner retains evidence before teardown and preserves exit ${status}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-bds-artifacts-"));
    const bin = join(root, "bin");
    const artifacts = join(root, "evidence");
    const trace = join(root, "docker-calls");
    try {
      for (const directory of [
        bin,
        "scripts",
        "tests/bds/world-template",
        "behavior-pack/scripts",
      ])
        await mkdir(resolve(root, directory), { recursive: true });
      await copyFile(
        resolve("scripts/run-bds-e2e.sh"),
        join(root, "scripts/run-bds-e2e.sh")
      );
      for (const file of [
        "tests/bds/world-template/mcpworld.mcworld",
        "behavior-pack/manifest.json",
        "behavior-pack/permissions.json",
      ])
        await writeFile(join(root, file), "fixture");
      const programs = {
        unzip: "#!/bin/sh\nexit 0\n",
        zip: "#!/bin/sh\n: > ../mcp-pack.zip\n",
        docker: `#!/bin/sh
printf '%s\\n' "$4" >> "$TEST_DOCKER_TRACE"
case "$4" in
  up) exit "$TEST_STACK_STATUS" ;;
  logs) echo "native fixture log" ;;
  ps) echo '[]' ;;
  cp) echo '{"receipts":[{"status":"failed"}]}' > "$6/suites.json" ;;
esac
`,
      };
      for (const [name, content] of Object.entries(programs))
        await writeFile(join(bin, name), content, { mode: 0o755 });
      const run = spawnSync("bash", ["scripts/run-bds-e2e.sh"], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          BDS_TEST_PROFILES: "core",
          BDS_ARTIFACT_DIR: artifacts,
          TEST_DOCKER_TRACE: trace,
          TEST_STACK_STATUS: String(status),
        },
      });
      expect(run.status).toBe(status);
      expect(await readFile(join(artifacts, "stack.log"), "utf8")).toContain(
        "native fixture log"
      );
      expect(
        JSON.parse(await readFile(join(artifacts, "suites.json"), "utf8"))
      ).toHaveProperty("receipts");
      const calls = (await readFile(trace, "utf8")).trim().split("\n");
      expect(calls.indexOf("cp")).toBeLessThan(calls.indexOf("down"));
      expect(calls[calls.length - 1]).toBe("down");
      await expect(access(join(root, ".bds-e2e"))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
