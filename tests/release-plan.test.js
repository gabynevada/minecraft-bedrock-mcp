import { test, expect } from "bun:test";
import { releasePlan } from "../scripts/release-plan.mjs";

const change = {
  version: "0.1.0",
  eventName: "push",
  ref: "refs/heads/main",
  beforeVersion: "2.0.0",
  published: false,
};
test("a version change on main prepares an experimental release", () => {
  expect(releasePlan(change)).toEqual({
    release: true,
    tag: "v0.1.0",
    prerelease: true,
  });
});
test("ordinary main commits do not rebuild the same version", () => {
  expect(releasePlan({ ...change, beforeVersion: "0.1.0" }).release).toBe(
    false
  );
});
test("feature branches and PRs cannot release", () => {
  expect(releasePlan({ ...change, ref: "refs/heads/feature" }).release).toBe(
    false
  );
  expect(releasePlan({ ...change, eventName: "pull_request" }).release).toBe(
    false
  );
});
test("manual retry on main is allowed for an unpublished version", () => {
  expect(
    releasePlan({
      ...change,
      eventName: "workflow_dispatch",
      beforeVersion: "0.1.0",
    }).release
  ).toBe(true);
});
test("published versions are never overwritten", () => {
  expect(
    releasePlan({ ...change, eventName: "workflow_dispatch", published: true })
      .release
  ).toBe(false);
});
test("tags must match package metadata", () => {
  expect(releasePlan({ ...change, ref: "refs/tags/v0.1.0" }).release).toBe(
    true
  );
  expect(() => releasePlan({ ...change, ref: "refs/tags/v2.0.0" })).toThrow(
    "Tag does not match"
  );
});
test("stable versions and prereleases are distinguished", () => {
  expect(releasePlan({ ...change, version: "1.0.0" }).prerelease).toBe(false);
  expect(releasePlan({ ...change, version: "1.1.0-beta.1" }).prerelease).toBe(
    true
  );
});
test("unsafe version values are rejected", () => {
  expect(() =>
    releasePlan({ ...change, version: "0.1.0\nrelease=true" })
  ).toThrow();
});
