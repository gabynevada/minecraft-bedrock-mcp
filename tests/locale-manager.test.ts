import { expect, test, describe, afterEach } from "bun:test";
import {
  t,
  createTranslator,
  setLocale,
  getCurrentLocale,
  initializeLocale,
  type LocaleMessages,
} from "../src/utils/i18n/locale-manager.js";

const messages: LocaleMessages = {
  en: {
    greeting: "Hello",
    error: (code: number) => `Error ${code}`,
    enOnly: "English only",
  },
  ja: {
    greeting: "こんにちは",
    error: (code: number) => `エラー ${code}`,
  },
};

// The locale manager is a process-wide singleton; reset it after each test so
// ordering can't leak state between cases.
afterEach(() => setLocale("en"));

describe("setLocale / getCurrentLocale", () => {
  test("round-trips the active locale", () => {
    setLocale("ja");
    expect(getCurrentLocale()).toBe("ja");
    setLocale("en");
    expect(getCurrentLocale()).toBe("en");
  });
});

describe("t", () => {
  test("returns the message for the active locale", () => {
    setLocale("en");
    expect(t(messages, "greeting")).toBe("Hello");
    setLocale("ja");
    expect(t(messages, "greeting")).toBe("こんにちは");
  });

  test("interpolates arguments for function entries", () => {
    setLocale("en");
    expect(t(messages, "error", 404)).toBe("Error 404");
    setLocale("ja");
    expect(t(messages, "error", 500)).toBe("エラー 500");
  });

  test("falls back to English when a key is missing in the locale", () => {
    setLocale("ja"); // 'enOnly' exists only in en
    expect(t(messages, "enOnly")).toBe("English only");
  });

  test("returns a marker when the key exists in no locale", () => {
    expect(t(messages, "nope")).toBe("[Missing translation: nope]");
  });
});

describe("createTranslator", () => {
  test("binds a message set and tracks the active locale", () => {
    const translate = createTranslator(messages);
    setLocale("en");
    expect(translate("greeting")).toBe("Hello");
    setLocale("ja");
    expect(translate("greeting")).toBe("こんにちは");
    expect(translate("error", 1)).toBe("エラー 1");
  });
});

describe("initializeLocale", () => {
  test("an explicit locale overrides auto-detection", () => {
    initializeLocale("ja");
    expect(getCurrentLocale()).toBe("ja");
  });
});
