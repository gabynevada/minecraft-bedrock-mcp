/**
 * Internationalization system (i18n)
 * Language switching for error, success, and informational messages
 */

/**
 * Supported languages
 */
export type SupportedLocale = "en" | "ja";

/**
 * Argument values accepted by parameterized translation messages.
 */
export type TranslationArg = string | number;

/**
 * A single message entry: either a static string or a function that builds
 * the string from positional arguments. `never[]` for the rest parameter lets
 * any concrete arity/typed message function (e.g. `(max: number) => string`)
 * remain assignable here while still forbidding `any`.
 */
export type TranslationEntry = string | ((...args: never[]) => string);

/**
 * Type definition for the message translation map
 */
export type TranslationMap = Record<string, TranslationEntry>;

/**
 * Collection of messages organized by language
 */
export interface LocaleMessages {
  en: TranslationMap;
  ja: TranslationMap;
}

/**
 * Global language settings manager
 */
class LocaleManager {
  private currentLocale: SupportedLocale = "en"; // Default is English

  /**
   * Get the current language
   */
  getLocale(): SupportedLocale {
    return this.currentLocale;
  }

  /**
   * Set the language
   * @param locale The language to set ('en' or 'ja')
   */
  setLocale(locale: SupportedLocale): void {
    this.currentLocale = locale;
  }

  /**
   * Automatically detect the language from environment variables
   */
  detectLocale(): SupportedLocale {
    // 1. Check the MINECRAFT_MCP_LANG environment variable
    const envLang = process.env.MINECRAFT_MCP_LANG;
    if (envLang === "ja" || envLang === "en") {
      return envLang;
    }

    // 2. Check the system language
    const systemLang = process.env.LANG || process.env.LANGUAGE || "";
    if (systemLang.startsWith("ja")) {
      return "ja";
    }

    // 3. Default is English
    return "en";
  }

  /**
   * Apply the automatically detected language
   */
  autoDetect(): void {
    this.currentLocale = this.detectLocale();
  }
}

/**
 * Global instance (singleton)
 */
export const localeManager = new LocaleManager();

/**
 * Helper function to retrieve a localized message
 *
 * @param messages Message object organized by language
 * @param key Message key
 * @param args Arguments passed to the message (for parameterized messages)
 * @returns The localized message
 *
 * @example
 * ```typescript
 * const messages = {
 *   en: { greeting: 'Hello', error: (code: number) => `Error ${code}` },
 *   ja: { greeting: 'Konnichiwa', error: (code: number) => `Era- ${code}` }
 * };
 *
 * t(messages, 'greeting'); // 'Hello' or its localized equivalent
 * t(messages, 'error', 404); // 'Error 404' or its localized equivalent
 * ```
 */
export function t(
  messages: LocaleMessages,
  key: string,
  ...args: TranslationArg[]
): string {
  const locale = localeManager.getLocale();
  const message = messages[locale]?.[key];

  // The map's function entries declare `never[]` params so that arbitrarily
  // typed message builders stay assignable; invoking them requires a single
  // controlled widening of the args tuple back to a callable signature.
  const invoke = (
    entry: (...a: never[]) => string,
    callArgs: TranslationArg[]
  ): string => (entry as (...a: TranslationArg[]) => string)(...callArgs);

  if (!message) {
    // Fallback: if the key is not found, try English
    const fallbackMessage = messages["en"]?.[key];
    if (!fallbackMessage) {
      return `[Missing translation: ${key}]`;
    }
    return typeof fallbackMessage === "function"
      ? invoke(fallbackMessage, args)
      : fallbackMessage;
  }

  return typeof message === "function" ? invoke(message, args) : message;
}

/**
 * Helper to create a translator bound to a specific message set
 */
export function createTranslator(messages: LocaleMessages) {
  return (key: string, ...args: TranslationArg[]): string =>
    t(messages, key, ...args);
}

/**
 * Initialize the language setting (called at server startup)
 */
export function initializeLocale(locale?: SupportedLocale): void {
  if (locale) {
    localeManager.setLocale(locale);
  } else {
    localeManager.autoDetect();
  }
}

/**
 * Convenience function to get the current language
 */
export function getCurrentLocale(): SupportedLocale {
  return localeManager.getLocale();
}

/**
 * Convenience function to change the language
 */
export function setLocale(locale: SupportedLocale): void {
  localeManager.setLocale(locale);
}
