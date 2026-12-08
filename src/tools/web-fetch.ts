import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { scanForCredentials } from "../core/credential-scan.js";
import { GroundlaneError, hint } from "../core/errors.js";
import { FetchContentCache, type CachedFetch } from "../core/fetch-content-cache.js";
import type { FetchPipeline } from "../core/fetch-pipeline.js";
import { Deadline, type ConcurrencyLimiter } from "../core/limits.js";
import { selectPassages, type Passage } from "../core/passage-rank.js";
import { hostOf, recordWebFetchUsage } from "../core/usage-log.js";
import type { McpModule } from "../mcp/registry.js";
import { structuredToolResult } from "../mcp/results.js";
import { resultEnvelopeSchema, toolError, withConcurrency } from "./common.js";

/**
 * Default page size. A whole page at the deployment output bound (100k chars) is
 * far above what MCP clients accept in one tool result (Claude Code defaults to
 * 25k tokens, and CJK text is roughly a token per character), so web_fetch
 * returns one page at a time and callers continue with nextContentOffset.
 */
const DEFAULT_PAGE_CHARS = 15_000;
/**
 * How much of a page is kept for paging and question answering. Each response is
 * still bounded by the page size, so this can exceed the per-response output bound.
 */
const DEFAULT_SOURCE_CHARS = 1_000_000;
const DEFAULT_MAX_PASSAGES = 5;

/** Shared across requests in one process/isolate; see FetchContentCache. */
const sharedCache = new FetchContentCache();

const inputSchema = z.object({
  url: z.url().refine((value) => ["http:", "https:"].includes(new URL(value).protocol), {
    message: "Only HTTP and HTTPS URLs are allowed",
  }),
  format: z.enum(["markdown", "text", "html"]).default("markdown"),
  selector: z.string().trim().min(1).max(500).optional(),
  waitFor: z.string().trim().min(1).max(500).optional(),
  render: z.enum(["auto", "never", "always"]).default("auto"),
  extract: z.enum(["article", "full"]).default("article"),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
  maxBytes: z.number().int().min(1_024).max(20_000_000).optional(),
  maxOutputChars: z.number().int().min(1_000).max(500_000).optional()
    .describe(`Maximum content characters in this response (default ${DEFAULT_PAGE_CHARS}); deployment policy may lower it.`),
  contentOffset: z.number().int().min(0).max(5_000_000).default(0)
    .describe("Character offset to start this page at; pass the previous page's nextContentOffset."),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/u).optional()
    .describe("contentHash from a previous response for this URL. Serves the page from a short-lived cache when possible, and rejects the call if the source changed."),
  question: z.string().trim().min(1).max(500).optional()
    .describe("Return only the passages most relevant to this question instead of a sequential page. Keyword-based (BM25), works for CJK and Latin text."),
  maxPassages: z.number().int().min(1).max(20).default(DEFAULT_MAX_PASSAGES)
    .describe("Maximum passages returned with question."),
}).superRefine((value, context) => {
  if (value.question !== undefined && value.contentOffset !== 0) {
    context.addIssue({ code: "custom", message: "question cannot be combined with contentOffset; read a passage's surroundings with contentOffset in a separate call" });
  }
});

const passageSchema = z.object({
  offset: z.number().int().nonnegative(),
  chars: z.number().int().nonnegative(),
  heading: z.string().optional(),
  score: z.number(),
});

const fetchDataSchema = z.object({
  requestedUrl: z.string(),
  finalUrl: z.string(),
  status: z.number().int(),
  contentType: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  author: z.string().optional(),
  publishedAt: z.string().optional(),
  content: z.string(),
  continuation: z.string().optional(),
  question: z.string().optional(),
  passages: z.array(passageSchema).optional(),
  totalPassages: z.number().int().nonnegative().optional(),
  format: z.enum(["markdown", "text", "html"]),
  engine: z.enum(["http", "reader", "browser"]),
  backend: z.string(),
  cached: z.boolean(),
  truncated: z.boolean(),
  sourceTruncated: z.boolean(),
  contentOffset: z.number().int().nonnegative(),
  totalContentChars: z.number().int().nonnegative(),
  nextContentOffset: z.number().int().nonnegative().nullable(),
  contentHash: z.string(),
  bytes: z.number().int().nonnegative(),
  blockedSubrequests: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
  fallbackReason: z.string().optional(),
});

export interface WebFetchModuleOptions {
  pipeline: FetchPipeline;
  limiter: ConcurrencyLimiter;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  /** Deployment bound on content characters in one response. */
  maxOutputChars: number;
  /** Characters of a page kept for paging and questions; defaults to max(maxOutputChars, 1M). */
  maxSourceChars?: number;
  cache?: FetchContentCache;
}

export function createWebFetchModule(options: WebFetchModuleOptions): McpModule {
  const cache = options.cache ?? sharedCache;
  const maxSourceChars = options.maxSourceChars ?? Math.max(options.maxOutputChars, DEFAULT_SOURCE_CHARS);
  return {
    name: "web_fetch",
    register(server: McpServer): void {
      server.registerTool(
        "web_fetch",
        {
          description:
            "Fetch a public HTTP(S) page as bounded Markdown, text, or HTML. For PDF or other binary documents use document_parse with source.kind=url instead. " +
            "Content is returned in pages (default " + DEFAULT_PAGE_CHARS + " characters): when nextContentOffset is not null, follow the continuation field, i.e. call again with contentOffset=nextContentOffset and expectedContentHash=contentHash; continuation pages are served from a short-lived cache when possible. " +
            "When you need specific facts rather than the whole page, pass question to get only the most relevant passages (with their offsets) in one call. " +
            "Effective byte and output limits are bounded by deployment policy; larger request limits cannot override it. sourceTruncated reports content cut at the deployment limit, which paging cannot recover. Check truncated before claiming complete retrieval. " +
            "Markdown and text use the built-in Groundlane Reader to remove page chrome and return article metadata; configured hosted Reader/browser fallbacks are used only when eligible and needed.",
          inputSchema,
          outputSchema: resultEnvelopeSchema(fetchDataSchema),
          annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (input, ctx) => {
          const started = performance.now();
          const deadline = new Deadline(input.timeoutMs ?? options.requestTimeoutMs);
          try {
            const maxBytes = Math.min(input.maxBytes ?? options.maxResponseBytes, options.maxResponseBytes);
            const requestKey = JSON.stringify([
              input.url, input.format, input.render, input.extract, input.selector ?? null, input.waitFor ?? null, maxBytes, maxSourceChars,
            ]);
            let source = input.expectedContentHash === undefined ? undefined : cache.get(requestKey, input.expectedContentHash);
            const cached = source !== undefined;
            if (source === undefined) {
              const result = await withConcurrency(
                options.limiter,
                deadline,
                ctx.mcpReq.signal,
                () =>
                  options.pipeline.fetch(
                    {
                      url: input.url,
                      format: input.format,
                      render: input.render,
                      extract: input.extract,
                      maxBytes,
                      maxOutputChars: maxSourceChars,
                      maxRedirects: 5,
                      deadline,
                      // A readable beginning of an oversized page beats an error; sourceTruncated reports it.
                      truncateAtMaxBytes: true,
                      ...(input.selector === undefined ? {} : { selector: input.selector }),
                      ...(input.waitFor === undefined ? {} : { waitFor: input.waitFor }),
                    },
                    ctx.mcpReq.signal,
                  ),
              );
              source = {
                content: result.content,
                contentHash: contentHashOf([result.raw.finalUrl, result.format, result.truncated], result.content),
                meta: {
                  finalUrl: result.raw.finalUrl,
                  status: result.raw.status,
                  contentType: result.raw.contentType,
                  engine: result.raw.engine,
                  backend: result.raw.backend,
                  ...(result.raw.blockedSubrequests === undefined ? {} : { blockedSubrequests: result.raw.blockedSubrequests }),
                  ...(result.raw.bodyTruncated === true ? { bodyTruncated: true } : {}),
                  ...(result.title === undefined ? {} : { title: result.title }),
                  ...(result.description === undefined ? {} : { description: result.description }),
                  ...(result.author === undefined ? {} : { author: result.author }),
                  ...(result.publishedAt === undefined ? {} : { publishedAt: result.publishedAt }),
                  format: result.format,
                  truncated: result.truncated,
                  bytes: result.bytes,
                  warnings: result.warnings,
                  ...(result.fallbackReason === undefined ? {} : { fallbackReason: result.fallbackReason }),
                },
              };
              cache.set(requestKey, source);
            }
            if (input.expectedContentHash !== undefined && input.expectedContentHash !== source.contentHash) {
              throw new GroundlaneError("INVALID_INPUT", "fetch", "Content changed since the previous page", false, undefined,
                hint("fetch.content_changed", "Restart at contentOffset=0 without expectedContentHash; the page content or its final URL changed."));
            }

            const pageChars = Math.min(input.maxOutputChars ?? DEFAULT_PAGE_CHARS, options.maxOutputChars);
            const warnings = [...source.meta.warnings];
            const view = input.question === undefined
              ? undefined
              : questionView(source, input.question, input.maxPassages, pageChars);
            if (input.question !== undefined && view === undefined) {
              warnings.push("No passage matched the question; returned the first page instead. Try other keywords or read the page in order.");
            }
            const page = view ?? sequentialView(source, input.contentOffset, pageChars);
            const scan = scanForCredentials(page.content);
            if (scan.found) warnings.push(scan.warning);

            const meta = source.meta;
            const data = {
              requestedUrl: input.url,
              finalUrl: meta.finalUrl,
              status: meta.status,
              contentType: meta.contentType,
              ...(meta.title === undefined ? {} : { title: meta.title }),
              ...(meta.description === undefined ? {} : { description: meta.description }),
              ...(meta.author === undefined ? {} : { author: meta.author }),
              ...(meta.publishedAt === undefined ? {} : { publishedAt: meta.publishedAt }),
              content: page.content,
              // Plain instruction next to the content: models act on this more
              // reliably than on the structured offset fields alone.
              ...(page.continuation === undefined ? {} : { continuation: page.continuation }),
              ...(view === undefined || input.question === undefined
                ? {}
                : { question: input.question, passages: view.passages, totalPassages: view.totalPassages }),
              format: meta.format,
              engine: meta.engine,
              backend: meta.backend,
              cached,
              truncated: meta.truncated || page.partial,
              sourceTruncated: meta.truncated,
              contentOffset: page.contentOffset,
              totalContentChars: page.totalContentChars,
              nextContentOffset: page.nextContentOffset,
              contentHash: source.contentHash,
              bytes: meta.bytes,
              ...(meta.blockedSubrequests === undefined ? {} : { blockedSubrequests: meta.blockedSubrequests }),
              durationMs: Math.round(performance.now() - started),
              warnings,
              ...(meta.fallbackReason === undefined ? {} : { fallbackReason: meta.fallbackReason }),
            };
            // Without a byte cut, truncated can only come from the character bound; with one, compare lengths.
            const charsTruncated = meta.bodyTruncated === true ? source.content.length >= maxSourceChars : meta.truncated;
            recordWebFetchUsage({
              host: hostOf(meta.finalUrl),
              contentType: meta.contentType,
              engine: meta.engine,
              mode: input.question !== undefined ? "question" : input.contentOffset > 0 ? "continuation" : "page",
              cache: cached ? "hit" : "miss",
              truncation: meta.bodyTruncated === true
                ? (charsTruncated ? "bytes+chars" : "bytes")
                : (charsTruncated ? "chars" : "none"),
              outcome: "ok",
              rawBytes: meta.bytes,
              totalContentChars: page.totalContentChars,
              returnedChars: page.content.length,
              durationMs: data.durationMs,
            });
            return structuredToolResult({ ok: true, data });
          } catch (error) {
            recordWebFetchUsage({
              host: hostOf(input.url),
              contentType: "",
              engine: "",
              mode: input.question !== undefined ? "question" : input.contentOffset > 0 ? "continuation" : "page",
              cache: "miss",
              truncation: "none",
              outcome: error instanceof GroundlaneError ? error.code : "UNKNOWN",
              rawBytes: 0,
              totalContentChars: 0,
              returnedChars: 0,
              durationMs: performance.now() - started,
            });
            return toolError(error, { tool: "fetch" });
          }
        },
      );
    },
  };
}

interface View {
  content: string;
  continuation?: string;
  contentOffset: number;
  totalContentChars: number;
  nextContentOffset: number | null;
  /** True when this response does not carry the whole source content. */
  partial: boolean;
}

function sequentialView(source: CachedFetch, offset: number, pageChars: number): View {
  const page = pageContent(source.content, { offset, pageChars });
  return {
    content: page.content,
    ...(page.nextContentOffset === null
      ? {}
      : {
          continuation:
            `Showing characters ${page.contentOffset}-${page.nextContentOffset} of ${page.totalContentChars}. ` +
            `For more, call web_fetch again with the same url and options plus contentOffset=${page.nextContentOffset} ` +
            `and expectedContentHash="${source.contentHash}".`,
        }),
    contentOffset: page.contentOffset,
    totalContentChars: page.totalContentChars,
    nextContentOffset: page.nextContentOffset,
    partial: page.contentOffset > 0 || page.nextContentOffset !== null,
  };
}

function questionView(
  source: CachedFetch,
  question: string,
  maxPassages: number,
  pageChars: number,
): (View & { passages: Omit<Passage, "text">[]; totalPassages: number }) | undefined {
  const separator = "\n\n[…]\n\n";
  const budget = Math.max(1, pageChars - separator.length * (maxPassages - 1));
  const selection = selectPassages(source.content, question, { maxPassages, maxChars: budget });
  if (selection.passages.length === 0) return undefined;
  const totalContentChars = source.content.length;
  const returnedChars = selection.passages.reduce((sum, passage) => sum + passage.chars, 0);
  const offsets = selection.passages.map((passage) => passage.offset).join(", ");
  return {
    content: selection.passages.map((passage) => passage.text.trim()).join(separator),
    continuation:
      `Returned the ${selection.passages.length} of ${selection.totalPassages} passages most related to the question, ` +
      `starting at character offsets ${offsets} of ${totalContentChars}. To read around a passage, call web_fetch again with the same url and options, ` +
      `without question, plus contentOffset=<passage offset> and expectedContentHash="${source.contentHash}".`,
    contentOffset: 0,
    totalContentChars,
    nextContentOffset: null,
    partial: returnedChars < totalContentChars,
    passages: selection.passages.map((passage) => ({
      offset: passage.offset,
      chars: passage.chars,
      ...(passage.heading === undefined ? {} : { heading: passage.heading }),
      score: passage.score,
    })),
    totalPassages: selection.totalPassages,
  };
}

function contentHashOf(hashInput: unknown[], content: string): string {
  return createHash("sha256").update(JSON.stringify([...hashInput, content])).digest("hex");
}

interface ContentPage {
  content: string;
  contentOffset: number;
  totalContentChars: number;
  nextContentOffset: number | null;
}

/**
 * Slices fetched content into one page, preferring to end on a line boundary.
 * Offsets are UTF-16 code units (JavaScript string indices), so paging never
 * materializes the whole page as a character array; boundaries never split a
 * surrogate pair.
 */
export function pageContent(content: string, options: { offset: number; pageChars: number }): ContentPage {
  if (options.offset > content.length) {
    throw new GroundlaneError("INVALID_INPUT", "fetch", "contentOffset exceeds the fetched content length", false, undefined,
      hint("fetch.offset_out_of_range", `Use a contentOffset between 0 and ${content.length}.`));
  }
  let end = Math.min(content.length, options.offset + options.pageChars);
  if (end < content.length) {
    // Prefer ending on a line boundary, without letting one long line stall progress.
    const count = end - options.offset;
    const lastNewline = content.lastIndexOf("\n", end - 1);
    if (lastNewline >= options.offset + Math.floor(count * 0.8)) end = lastNewline + 1;
    else if (end > options.offset + 1 && isHighSurrogate(content.charCodeAt(end - 1))) end -= 1;
  }
  return {
    content: content.slice(options.offset, end),
    contentOffset: options.offset,
    totalContentChars: content.length,
    nextContentOffset: end < content.length ? end : null,
  };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
