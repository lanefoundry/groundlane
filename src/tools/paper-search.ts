import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { OpenAlexProvider, openAlexWorkPath } from "../adapters/research/openalex.js";
import {
  type PaperMetadata,
  type PaperSearchResult,
  SemanticScholarProvider,
} from "../adapters/research/semantic-scholar.js";
import { GroundlaneError } from "../core/errors.js";
import { Deadline, type ConcurrencyLimiter, withinDeadline } from "../core/limits.js";
import type { McpModule } from "../mcp/registry.js";
import { structuredToolResult } from "../mcp/results.js";
import { resultEnvelopeSchema, toolError, withConcurrency } from "./common.js";

const paperSearchInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe("Search query for academic papers."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(10)
    .describe("Maximum papers to return. Default: 10."),
  offset: z
    .number()
    .int()
    .min(0)
    .max(9900)
    .default(0)
    .describe("Pagination offset. Default: 0."),
});

const paperLookupInputSchema = z.object({
  paperId: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe("Semantic Scholar paper ID, OpenAlex work ID (e.g. 'W3027879771'), DOI, ArXiv ID (e.g. 'ArXiv:2301.00001'), or corpus ID."),
});

const authorSchema = z.object({
  name: z.string(),
  authorId: z.string().nullable(),
});

const refSchema = z.object({
  paperId: z.string(),
  title: z.string(),
});

const paperSchema = z.object({
  paperId: z.string(),
  title: z.string(),
  abstract: z.string().nullable(),
  year: z.number().nullable(),
  venue: z.string().nullable(),
  citationCount: z.number().nullable(),
  authors: z.array(authorSchema),
  tldr: z.string().nullable(),
  externalIds: z.record(z.string(), z.string()).nullable(),
  url: z.string(),
  openAccessPdf: z.string().nullable(),
  fieldsOfStudy: z.array(z.string()).nullable(),
  references: z.array(refSchema).nullable(),
  citations: z.array(refSchema).nullable(),
});

const searchDataSchema = z.object({
  papers: z.array(paperSchema),
  total: z.number().int().nonnegative(),
  engine: z.string(),
});

const lookupDataSchema = paperSchema;

export interface PaperSearchModuleOptions {
  apiKey?: string | undefined;
  openAlexApiKey?: string | undefined;
  limiter: ConcurrencyLimiter;
  requestTimeoutMs: number;
  maxOutputChars: number;
}

interface PaperProvider {
  search(query: string, signal: AbortSignal, limit: number, offset: number): Promise<PaperSearchResult>;
  getPaper(paperId: string, signal: AbortSignal): Promise<PaperMetadata>;
}

/** Whether the fallback may answer after the primary failed with `error`. */
function shouldFallBack(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return false;
  return !(error instanceof GroundlaneError) || error.code !== "INVALID_INPUT";
}

/**
 * Semantic Scholar first (it adds TL;DRs, references and citations), OpenAlex when it is
 * rate limited or failing. Without its own key, Semantic Scholar shares one public pool
 * that is often exhausted, so it fails fast here instead of retrying.
 */
export class FallbackPaperProvider implements PaperProvider {
  constructor(
    private readonly primary: PaperProvider,
    private readonly fallback: PaperProvider,
  ) {}

  async search(query: string, signal: AbortSignal, limit: number, offset: number): Promise<PaperSearchResult> {
    try {
      return await this.primary.search(query, signal, limit, offset);
    } catch (error) {
      if (!shouldFallBack(error, signal)) throw error;
      return this.fallback.search(query, signal, limit, offset);
    }
  }

  async getPaper(paperId: string, signal: AbortSignal): Promise<PaperMetadata> {
    // OpenAlex work ids mean nothing to Semantic Scholar.
    if (/^(?:W\d+|https?:\/\/openalex\.org\/W\d+)$/iu.test(paperId.trim())) {
      return this.fallback.getPaper(paperId, signal);
    }
    try {
      return await this.primary.getPaper(paperId, signal);
    } catch (error) {
      // Semantic Scholar hashes and corpus ids cannot be resolved by OpenAlex.
      if (!shouldFallBack(error, signal) || openAlexWorkPath(paperId) === undefined) throw error;
      return this.fallback.getPaper(paperId, signal);
    }
  }
}

export function createPaperSearchModule(
  options: PaperSearchModuleOptions,
): McpModule {
  const provider = new FallbackPaperProvider(
    new SemanticScholarProvider({
      apiKey: options.apiKey,
      timeoutMs: options.requestTimeoutMs,
      ...(options.apiKey === undefined ? { maxRetries: 0 } : {}),
    }),
    new OpenAlexProvider({ apiKey: options.openAlexApiKey, timeoutMs: options.requestTimeoutMs }),
  );

  return {
    name: "paper_search",
    register(server: McpServer) {
      server.registerTool(
        "paper_search",
        {
          description:
            "Search academic papers on Semantic Scholar, falling back to OpenAlex when Semantic Scholar is rate limited or unavailable (`engine` says which answered; OpenAlex results have no TL;DR and use OpenAlex work ids). Returns structured metadata including title, abstract, authors, year, venue, citation count, external IDs (DOI, ArXiv), open access PDF link, and fields of study. Does not provide full-text content.",
          inputSchema: paperSearchInputSchema,
          outputSchema: resultEnvelopeSchema(searchDataSchema),
        },
        async (input, context) => {
          const deadline = new Deadline(options.requestTimeoutMs);
          try {
            const result = await withConcurrency(
              options.limiter,
              deadline,
              context.mcpReq.signal,
              () =>
                withinDeadline(
                  (signal) => provider.search(input.query, signal, input.limit, input.offset),
                  deadline,
                  context.mcpReq.signal,
                  "paper-search",
                ),
            );

            return structuredToolResult({ ok: true, data: result });
          } catch (error) {
            return toolError(error, { tool: "paper_search" });
          }
        },
      );

      server.registerTool(
        "paper_lookup",
        {
          description:
            "Look up a specific academic paper by Semantic Scholar ID, OpenAlex work ID, DOI, or ArXiv ID. Returns full metadata including references and citations from Semantic Scholar; when it is rate limited, DOIs, ArXiv and OpenAlex ids are answered by OpenAlex, listing up to 100 references and the 100 most-cited citing papers. Use paper_search to discover papers first, then paper_lookup for detailed metadata on a specific paper.",
          inputSchema: paperLookupInputSchema,
          outputSchema: resultEnvelopeSchema(lookupDataSchema),
        },
        async (input, context) => {
          const deadline = new Deadline(options.requestTimeoutMs);
          try {
            const result = await withConcurrency(
              options.limiter,
              deadline,
              context.mcpReq.signal,
              () =>
                withinDeadline(
                  (signal) => provider.getPaper(input.paperId, signal),
                  deadline,
                  context.mcpReq.signal,
                  "paper-lookup",
                ),
            );

            return structuredToolResult({ ok: true, data: result });
          } catch (error) {
            return toolError(error, { tool: "paper_lookup" });
          }
        },
      );
    },
  };
}
