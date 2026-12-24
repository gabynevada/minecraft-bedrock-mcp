import { z } from "zod";
import { inputContract, toolInputMetadata } from "../schema-helpers.js";
import { BaseTool, SequenceStep } from "../base/tool.js";
import { ToolCallResult, ToolCallData, InputSchema } from "../../types.js";

/**
 * Subset of the MediaWiki API JSON response shape used by this tool.
 */
interface MediaWikiSearchItem {
  title: string;
  snippet: string;
  size?: number;
  wordcount?: number;
  timestamp?: string;
}

interface MediaWikiPage {
  title?: string;
  extract?: string;
  fullurl?: string;
  touched?: string;
  missing?: boolean | string;
}

interface MediaWikiSection {
  index: string;
  line: string;
  level: string;
  anchor: string;
}

interface MediaWikiResponse {
  error?: { info?: string; code?: string };
  query?: {
    search?: MediaWikiSearchItem[];
    searchinfo?: { totalhits?: number; suggestion?: string };
    pages?: Record<string, MediaWikiPage>;
  };
  parse?: {
    sections?: MediaWikiSection[];
    text?: { "*"?: string };
  };
}

/**
 * Normalized search result returned by {@link MinecraftWikiTool}.
 */
interface WikiSearchResult {
  pages: {
    title: string;
    snippet: string;
    size: number | undefined;
    wordcount: number | undefined;
    timestamp: string | undefined;
  }[];
  totalHits: number;
  suggestion: string | null;
}

interface WikiPageSummary {
  title: string | undefined;
  summary: string;
  url: string | undefined;
  lastModified: string | undefined;
  sections: string[];
}

interface WikiPageContent {
  title: string | undefined;
  extract: string;
  url: string | undefined;
  lastModified: string | undefined;
}

interface WikiSection {
  title: string;
  level: string;
  content: string;
  anchor: string;
}

type WikiResult =
  | WikiSearchResult
  | WikiPageSummary
  | WikiPageContent
  | WikiSection
  | { error: string }
  | null;

const inputFields = {
  action: z
    .enum(["search", "get_page", "get_page_summary", "get_section", "sequence"])
    .describe("Wiki search action to perform"),
  query: z
    .string()
    .describe(
      'Search query (e.g., "give command", "diamond sword", "teleport", "setblock")'
    )
    .optional(),
  page_title: z
    .string()
    .describe("Specific wiki page title to retrieve")
    .optional(),
  title: z
    .string()
    .describe("Wiki page title (alternative parameter name for compatibility)")
    .optional(),
  section: z
    .string()
    .describe("Specific section name within a page")
    .optional(),
  focus: z
    .enum([
      "commands",
      "blocks",
      "items",
      "entities",
      "mechanics",
      "bedrock_edition",
      "education_edition",
    ])
    .describe("Focus area for search results")
    .optional(),
  steps: z
    .array(
      z
        .object({
          type: z
            .enum([
              "search",
              "get_page",
              "get_page_summary",
              "get_section",
              "wait",
            ])
            .describe("Wiki action type"),
          query: z
            .string()
            .describe("Search query for search action")
            .optional(),
          title: z
            .string()
            .describe("Page title for get_page/get_section actions")
            .optional(),
          page_title: z
            .string()
            .describe("Alternative page title parameter")
            .optional(),
          section: z
            .string()
            .describe("Section name for get_section action")
            .optional(),
          focus: z
            .enum([
              "commands",
              "blocks",
              "items",
              "entities",
              "mechanics",
              "bedrock_edition",
              "education_edition",
            ])
            .describe("Search focus area")
            .optional(),
          wait_time: z
            .number()
            .describe("Wait time in seconds after this step")
            .optional(),
        })
        .passthrough()
        .describe("Wiki sequence step")
    )
    .describe(
      'Array of wiki search actions for sequence. Example: [{"type":"search","query":"give command","focus":"commands"},{"type":"get_page","title":"Commands/give"},{"type":"get_section","title":"Commands/give","section":"Syntax"}]. Use this to break down information gathering into manageable steps instead of getting overwhelming responses.'
    )
    .optional(),
};

function createInputSchema() {
  const { branch, actions } = inputContract("minecraft_wiki", inputFields);
  return actions([
    branch("search", ["focus"], ["query"]),
    ...["get_page", "get_page_summary", "get_section"].flatMap((action) => [
      branch(
        action,
        ["title"],
        ["page_title", ...(action === "get_section" ? ["section"] : [])]
      ),
      branch(
        action,
        ["page_title"],
        ["title", ...(action === "get_section" ? ["section"] : [])]
      ),
    ]),
  ]);
}

const MAX_REDIRECTS = 20;

/** Follows redirects, but never from https to an address that anyone on the way
 * can read and change. */
async function fetchSecurely(
  address: string,
  init: RequestInit
): Promise<Response> {
  let url = address;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const response = await fetch(url, { ...init, redirect: "manual" });
    const next = response.headers.get("location");
    if (response.status < 300 || response.status > 399 || next === null)
      return response;
    await response.body?.cancel();
    url = new URL(next, url).href;
    if (!url.startsWith("https://"))
      throw new Error(`A redirect to ${url} is not safe`);
  }
  throw new Error(`More than ${MAX_REDIRECTS} redirects`);
}

/**
 * Minecraft Wiki search tool
 * Uses the MediaWiki API to search for information on the Minecraft Wiki
 * and provides information specific to Bedrock Edition
 */
export class MinecraftWikiTool extends BaseTool {
  readonly name = "minecraft_wiki";
  readonly description =
    "Search Minecraft Wiki for Bedrock Edition and Education Edition commands, blocks, items, entities, and game mechanics. Excludes Java Edition-only features. Retrieves Minecraft Wiki reference content; check edition-specific details. Use sequence action for step-by-step information gathering: 1) search for topic, 2) get specific page, 3) get detailed section - reduces overwhelming responses.";

  override readonly nativeInputSchema = createInputSchema();
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  /**
   * Executes a Minecraft Wiki search
   *
   * @param args - Wiki search parameters
   * @param args.action - Action to perform (search, get_page, get_page_summary, get_section)
   * @param args.query - Search query
   * @param args.page_title - Page title to retrieve
   * @param args.title - Page title to retrieve (for compatibility)
   * @param args.section - Section name to retrieve
   * @param args.focus - Search focus (commands, blocks, items, etc.)
   * @returns Wiki search results
   */
  async execute(args: {
    action: string;
    query?: string;
    page_title?: string;
    title?: string;
    section?: string;
    focus?: string;
    steps?: SequenceStep[];
  }): Promise<ToolCallResult> {
    try {
      const { action } = args;
      let result: WikiResult;
      let message: string;

      switch (action) {
        case "search": {
          if (!args.query) {
            return {
              success: false,
              message: "Query required for search action",
            };
          }
          result = await this.searchWiki(args.query, args.focus);
          message = `Wiki search completed for: "${args.query}"`;
          break;
        }

        case "get_page": {
          const pageTitle = args.page_title || args.title;
          if (!pageTitle) {
            return {
              success: false,
              message: "Page title required for get_page action",
            };
          }
          result = await this.getPageContent(pageTitle);
          message = `Retrieved wiki page: "${pageTitle}"`;
          break;
        }

        case "get_page_summary": {
          const summaryTitle = args.page_title || args.title;
          if (!summaryTitle) {
            return {
              success: false,
              message: "Page title required for get_page_summary action",
            };
          }
          result = await this.getPageSummary(summaryTitle);
          message = `Retrieved wiki page summary: "${summaryTitle}"`;
          break;
        }

        case "get_section": {
          const sectionPageTitle = args.page_title || args.title;
          if (!sectionPageTitle || !args.section) {
            return {
              success: false,
              message: "Page title and section required for get_section action",
            };
          }
          result = await this.getPageSection(sectionPageTitle, args.section);
          message = `Retrieved section "${args.section}" from page "${sectionPageTitle}"`;
          break;
        }

        case "sequence":
          if (!args.steps) {
            return this.createErrorResponse(
              "steps array is required for sequence action"
            );
          }
          return await this.executeSequence(args.steps as SequenceStep[]);

        default:
          return {
            success: false,
            message: `Unknown action: ${action}. Supported actions: search, get_page, get_page_summary, get_section, sequence`,
          };
      }

      if (result === null)
        return this.createErrorResponse("Wiki page or content not found");
      if ("error" in result) return this.createErrorResponse(result.error);
      return {
        success: true,
        message: message,
        data: {
          action,
          // WikiResult values are plain JSON-serializable objects.
          ...(result !== null
            ? { result: result as unknown as ToolCallData }
            : {}),
          timestamp: Date.now(),
        },
      };
    } catch (error) {
      return {
        success: false,
        message: `Minecraft Wiki search error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Calls the MediaWiki API
   *
   * @param params - API parameters
   * @returns API response
   * @private
   */
  /**
   * Wraps an error with a new message while preserving the original as the
   * cause. `Error.cause` is set explicitly because the configured TS lib
   * (ES2020) does not yet expose the ErrorOptions constructor argument.
   */
  private wrapError(message: string, cause: unknown): Error {
    const wrapped = new Error(message);
    (wrapped as Error & { cause?: unknown }).cause = cause;
    return wrapped;
  }

  private async callMediaWikiAPI(
    params: Record<string, string>
  ): Promise<MediaWikiResponse> {
    const baseParams = {
      format: "json",
      origin: "*",
      ...params,
    };

    const url = `https://minecraft.wiki/api.php?${new URLSearchParams(baseParams).toString()}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetchSecurely(url, {
        method: "GET",
        headers: {
          "User-Agent": "Minecraft-Bedrock-MCP-Server/1.0",
          Accept: "application/json",
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const data = (await response.json()) as MediaWikiResponse;

      if (data.error) {
        throw new Error(
          `MediaWiki API Error: ${data.error.info || data.error.code}`
        );
      }

      return data;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw this.wrapError(
          "MediaWiki API request timed out (8 seconds)",
          error
        );
      }
      throw this.wrapError(
        `MediaWiki API call failed: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Executes a Wiki search
   *
   * @param query - Search query
   * @param focus - Search focus
   * @returns Search results
   * @private
   */
  private async searchWiki(
    query: string,
    focus?: string
  ): Promise<WikiSearchResult> {
    // Adjust the query to prioritize information specific to Bedrock Edition/Education Edition
    let searchQuery = query;
    if (focus === "bedrock_edition" || focus === "commands") {
      searchQuery += " bedrock edition OR education edition";
    } else if (focus === "education_edition") {
      searchQuery += " education edition OR classroom mode";
    }

    const searchParams = {
      action: "query",
      list: "search",
      srsearch: searchQuery,
      srlimit: "5", // Reduced from 10 to 5 for faster performance
      srinfo: "totalhits|suggestion",
      srprop: "size|wordcount|timestamp|snippet", // Retrieve only the necessary information
    };

    const searchResult = await this.callMediaWikiAPI(searchParams);

    const searchItems = searchResult.query?.search;
    if (!searchItems) {
      return { pages: [], totalHits: 0, suggestion: null };
    }

    // Process the search results and prioritize Bedrock Edition-related content
    const pages = searchItems
      .filter((page) => this.isBedrockRelevant(page.title, page.snippet))
      .map((page) => ({
        title: page.title,
        snippet: this.cleanSnippet(page.snippet),
        size: page.size,
        wordcount: page.wordcount,
        timestamp: page.timestamp,
      }));

    return {
      pages,
      totalHits: searchResult.query?.searchinfo?.totalhits || 0,
      suggestion: searchResult.query?.searchinfo?.suggestion || null,
    };
  }

  /**
   * Retrieves a page summary
   *
   * @param pageTitle - Page title
   * @returns Page summary
   * @private
   */
  private async getPageSummary(
    pageTitle: string
  ): Promise<WikiPageSummary | { error: string } | null> {
    const summaryParams = {
      action: "query",
      prop: "extracts|info",
      titles: pageTitle,
      exintro: "true",
      explaintext: "true",
      exchars: "300", // Reduced from 500 to 300
      inprop: "url",
    };

    const summaryResult = await this.callMediaWikiAPI(summaryParams);

    const pagesMap = summaryResult.query?.pages;
    if (!pagesMap) {
      return null;
    }

    const pages = Object.values(pagesMap);
    const page = pages[0];

    if (!page) {
      return null;
    }

    if (page.missing !== undefined && page.missing !== false) {
      return { error: `Page "${pageTitle}" not found` };
    }

    return {
      title: page.title,
      summary: this.extractBedrockInfo(page.extract || ""),
      url: page.fullurl,
      lastModified: page.touched,
      sections: [], // Sections are retrieved separately via get_section
    };
  }

  /**
   * Retrieves page content
   *
   * @param pageTitle - Page title
   * @returns Page content
   * @private
   */
  private async getPageContent(
    pageTitle: string
  ): Promise<WikiPageContent | null> {
    const contentParams = {
      action: "query",
      prop: "extracts|info",
      titles: pageTitle,
      explaintext: "true",
      exsectionformat: "wiki",
      inprop: "url",
    };

    const contentResult = await this.callMediaWikiAPI(contentParams);

    const pagesMap = contentResult.query?.pages;
    if (!pagesMap) {
      return null;
    }

    const pages = Object.values(pagesMap);
    const page = pages[0];

    if (!page || (page.missing !== undefined && page.missing !== false)) {
      return null;
    }

    return {
      title: page.title,
      extract: page.extract || "",
      url: page.fullurl,
      lastModified: page.touched,
    };
  }

  /**
   * Retrieves a specific section of a page
   *
   * @param pageTitle - Page title
   * @param sectionName - Section name
   * @returns Section content
   * @private
   */
  private async getPageSection(
    pageTitle: string,
    sectionName: string
  ): Promise<WikiSection | { error: string } | null> {
    // First, retrieve all sections of the page
    const sectionsParams = {
      action: "parse",
      page: pageTitle,
      prop: "sections",
    };

    const sectionsResult = await this.callMediaWikiAPI(sectionsParams);

    const sections = sectionsResult.parse?.sections;
    if (!sections) {
      return null;
    }

    // Find the section matching the section name
    const section = sections.find(
      (s) =>
        s.line.toLowerCase().includes(sectionName.toLowerCase()) ||
        s.anchor.toLowerCase().includes(sectionName.toLowerCase())
    );

    if (!section) {
      return {
        error: `Section "${sectionName}" not found in page "${pageTitle}"`,
      };
    }

    // Retrieve the section content
    const sectionParams = {
      action: "parse",
      page: pageTitle,
      section: section.index,
      prop: "text",
      disablelimitreport: "true",
    };

    const sectionResult = await this.callMediaWikiAPI(sectionParams);

    if (!sectionResult.parse?.text?.["*"]) return null;
    return {
      title: section.line,
      level: section.level,
      content: this.extractBedrockInfo(sectionResult.parse?.text?.["*"] || ""),
      anchor: section.anchor,
    };
  }

  /**
   * Checks whether the content is related to Bedrock Edition/Education Edition
   *
   * @param title - Page title
   * @param snippet - Page snippet
   * @returns Whether the content is related to Bedrock/Education Edition
   * @private
   */
  private isBedrockRelevant(title: string, snippet: string): boolean {
    const supportedKeywords = [
      "bedrock",
      "pocket edition",
      "mcpe",
      "behavior pack",
      "resource pack",
      "addon",
      "marketplace",
      "education edition",
      "minecraft education",
      "edu",
      "mcee",
      "classroom mode",
    ];

    const javaOnlyKeywords = [
      "java edition only",
      "java exclusive",
      "not available in bedrock",
      "java edition exclusive",
      "pc edition only",
      "desktop only",
      "mod support",
      "forge",
      "fabric",
      "optifine",
      "not supported in bedrock",
      "bedrock does not support",
    ];

    const text = (title + " " + snippet).toLowerCase();

    // Exclude Java-only features
    if (javaOnlyKeywords.some((keyword) => text.includes(keyword))) {
      return false;
    }

    // Has Bedrock/Education Edition-related keywords, or is general content
    return (
      supportedKeywords.some((keyword) => text.includes(keyword)) ||
      !text.includes("java edition")
    );
  }

  /**
   * Removes HTML tags from a snippet
   *
   * @param snippet - Original snippet
   * @returns Clean snippet
   * @private
   */
  private cleanSnippet(snippet: string): string {
    return snippet
      .replace(/<[^>]+>/g, "") // Remove HTML tags
      .replace(/&[^;]+;/g, " ") // Remove HTML entities
      .replace(/\s+/g, " ") // Collapse consecutive whitespace into a single space
      .trim();
  }

  /**
   * Extracts Bedrock Edition information from content
   *
   * @param content - Original content
   * @returns Bedrock Edition-related information
   * @private
   */
  private extractBedrockInfo(content: string): string {
    if (!content) return "";

    // Remove HTML tags
    const cleanContent = content.replace(/<[^>]+>/g, "");

    // Emphasize information specific to Bedrock Edition
    const bedrockSections = [
      "bedrock edition",
      "pocket edition",
      "behavior pack",
      "commands",
      "syntax",
    ];

    // Split by section and extract the relevant parts
    const lines = cleanContent.split("\n");
    const relevantLines: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      if (rawLine === undefined) {
        continue;
      }
      const line = rawLine.toLowerCase();
      if (bedrockSections.some((section) => line.includes(section))) {
        // Include a few lines before and after the relevant section
        const start = Math.max(0, i - 2);
        const end = Math.min(lines.length, i + 5);
        relevantLines.push(...lines.slice(start, end));
        i = end - 1; // Skip ahead on the next loop iteration
      }
    }

    return relevantLines.length > 0
      ? relevantLines.join("\n")
      : cleanContent.slice(0, 1000);
  }

  /**
   * Executes a Wiki-specific sequence step
   *
   * @param step - Step to execute
   * @param index - Step index
   * @returns Step execution result
   *
   * @protected
   * @override
   */
  protected override async executeSequenceStep(
    step: SequenceStep,
    index: number
  ): Promise<ToolCallResult> {
    // The wait step is handled by the base class
    if (step.type === "wait") {
      return await super.executeSequenceStep(step, index);
    }

    // Execute the Wiki-specific step. The step carries the action as its
    // `type` plus optional, loosely-typed parameters; narrow each one to the
    // shape `execute` expects. Also copy `title` to `page_title` for
    // compatibility.
    const pageTitle =
      typeof step.page_title === "string"
        ? step.page_title
        : typeof step.title === "string"
          ? step.title
          : undefined;
    const wikiArgs: Parameters<MinecraftWikiTool["execute"]>[0] = {
      action: step.type,
      ...(typeof step.query === "string" ? { query: step.query } : {}),
      ...(pageTitle !== undefined ? { page_title: pageTitle } : {}),
      ...(typeof step.title === "string" ? { title: step.title } : {}),
      ...(typeof step.section === "string" ? { section: step.section } : {}),
      ...(typeof step.focus === "string" ? { focus: step.focus } : {}),
      ...(Array.isArray(step.steps)
        ? { steps: step.steps as SequenceStep[] }
        : {}),
    };
    const result = await this.execute(wikiArgs);

    // Keep results concise within a sequence
    if (result.success && result.data && typeof result.data === "object") {
      const data = result.data as { result?: WikiResult };
      const wikiResult = data.result ?? null;

      // For search results, show only the count
      if (
        step.type === "search" &&
        wikiResult !== null &&
        "pages" in wikiResult
      ) {
        const stepQuery =
          typeof step.query === "string" ? step.query : "unknown";
        return {
          success: true,
          message: `Step ${index + 1}: Found ${wikiResult.pages.length} results for "${stepQuery}"`,
          data: {
            action: step.type,
            count: wikiResult.pages.length,
            titles: wikiResult.pages.slice(0, 3).map((p) => p.title),
          },
        };
      }

      // For page retrieval, show only the summary
      if (step.type === "get_page" || step.type === "get_page_summary") {
        const title =
          wikiResult !== null &&
          "title" in wikiResult &&
          typeof wikiResult.title === "string"
            ? wikiResult.title
            : undefined;
        const summary =
          wikiResult !== null && "summary" in wikiResult
            ? wikiResult.summary
            : undefined;
        const extract =
          wikiResult !== null && "extract" in wikiResult
            ? wikiResult.extract
            : undefined;
        return {
          success: true,
          message: `Step ${index + 1}: Retrieved page "${title || "unknown"}"`,
          data: {
            action: step.type,
            ...(title !== undefined ? { title } : {}),
            summary: (summary ?? extract ?? "").substring(0, 150) + "...",
          },
        };
      }

      // For section retrieval, show only a summary of the section content
      if (step.type === "get_section") {
        const stepSection =
          typeof step.section === "string" ? step.section : undefined;
        const sectionTitle =
          wikiResult !== null &&
          "title" in wikiResult &&
          typeof wikiResult.title === "string"
            ? wikiResult.title
            : undefined;
        const sectionContent =
          wikiResult !== null && "content" in wikiResult
            ? wikiResult.content
            : undefined;
        return {
          success: true,
          message: `Step ${index + 1}: Retrieved section "${sectionTitle || stepSection}" from page`,
          data: {
            action: step.type,
            section: sectionTitle || stepSection || "",
            content: sectionContent
              ? sectionContent.substring(0, 200) + "..."
              : "Section content retrieved",
          },
        };
      }
    }

    return result;
  }
}
