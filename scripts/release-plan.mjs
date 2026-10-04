import { readFileSync, appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

export function releasePlan({
  version,
  eventName,
  ref,
  beforeVersion,
  published,
}) {
  if (
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(
      version
    )
  ) {
    throw new Error(
      "Package version must be a release version such as 0.1.0 or 0.2.0-beta.1"
    );
  }
  const tag = `v${version}`;
  const tagEvent = ref.startsWith("refs/tags/");
  if (tagEvent && ref !== `refs/tags/${tag}`)
    throw new Error("Tag does not match package.json version");
  const supportedRef = ref === "refs/heads/main" || tagEvent;
  const supportedEvent =
    eventName === "push" || eventName === "workflow_dispatch";
  const changed =
    eventName === "workflow_dispatch" || tagEvent || beforeVersion !== version;
  return {
    release: supportedRef && supportedEvent && changed && !published,
    tag,
    prerelease: version.startsWith("0.") || version.includes("-"),
  };
}

if (import.meta.main) {
  const version = JSON.parse(readFileSync("package.json", "utf8")).version;
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  let beforeVersion = null;
  if (
    process.env.GITHUB_EVENT_NAME === "push" &&
    process.env.GITHUB_REF === "refs/heads/main" &&
    event.before &&
    !/^0+$/.test(event.before)
  ) {
    if (!/^[a-f0-9]{40}$/.test(event.before))
      throw new Error("Invalid previous commit SHA");
    beforeVersion = JSON.parse(
      execFileSync("git", ["show", `${event.before}:package.json`], {
        encoding: "utf8",
      })
    ).version;
  }
  const plan = releasePlan({
    version,
    eventName: process.env.GITHUB_EVENT_NAME,
    ref: process.env.GITHUB_REF,
    beforeVersion,
    published: process.env.RELEASE_PUBLISHED === "true",
  });
  for (const [key, value] of Object.entries(plan))
    appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  console.log(JSON.stringify(plan));
}
