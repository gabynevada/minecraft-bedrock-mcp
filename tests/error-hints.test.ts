import { expect, test, describe } from "bun:test";
import { enrichErrorWithHints } from "../src/utils/error-hints.js";

describe("enrichErrorWithHints", () => {
  test("an empty message is returned unchanged", () => {
    expect(enrichErrorWithHints("")).toBe("");
  });

  test("an unrecognized error is passed through verbatim", () => {
    const msg = "Something totally unexpected happened";
    expect(enrichErrorWithHints(msg)).toBe(msg);
  });

  test("preserves the original message and appends the hint", () => {
    const msg = "Unknown block: minecraft:daimond_block";
    const out = enrichErrorWithHints(msg);
    expect(out.startsWith(msg)).toBe(true);
    expect(out).toContain("minecraft_wiki");
  });

  test("block-id errors point at the wiki tool", () => {
    expect(enrichErrorWithHints("invalid block type")).toContain(
      "valid block IDs"
    );
    expect(enrichErrorWithHints("cannot find block foo")).toContain(
      "minecraft_wiki"
    );
  });

  test("player errors suggest the player tool", () => {
    const out = enrichErrorWithHints("player not found: Steve");
    expect(out).toContain("list_all_players");
  });

  test("out-of-bounds errors suggest get_location", () => {
    expect(enrichErrorWithHints("position out of world bounds")).toContain(
      "get_location"
    );
  });

  test("permission errors mention operator permissions", () => {
    expect(enrichErrorWithHints("permission denied")).toContain(
      "operator permissions"
    );
  });

  test("matching is case-insensitive", () => {
    expect(enrichErrorWithHints("UNKNOWN ITEM xyz")).not.toBe(
      "UNKNOWN ITEM xyz"
    );
  });

  test("the first matching pattern wins (one hint only)", () => {
    const out = enrichErrorWithHints("syntax error in command");
    // Exactly one hint block is appended (one blank-line separator).
    expect(out.split("💡")).toHaveLength(2);
  });
});
