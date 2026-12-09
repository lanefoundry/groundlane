/**
 * Per-call usage events, written to an Analytics Engine dataset when one is
 * configured (a no-op otherwise). Used to decide product questions such as how
 * often web_fetch hits its download or character limits.
 *
 * Privacy: events carry the host only. Never add full URLs, paths, query
 * strings, questions, hashes of any of those, or caller identity.
 *
 * Data point layout (field names follow OpenTelemetry where one exists):
 *   index   gen_ai.tool.name ("web_fetch")
 *   blob1   gen_ai.tool.name
 *   blob2   server version
 *   blob3   host
 *   blob4   content type (media type only, lowercased)
 *   blob5   engine (http | reader | browser | "")
 *   blob6   mode (page | continuation | question)
 *   blob7   cache (hit | miss)
 *   blob8   truncation (none | bytes | chars | bytes+chars)
 *   blob9   outcome ("ok" or error.type, e.g. OUTPUT_LIMIT)
 *   double1 raw bytes downloaded
 *   double2 total content characters kept
 *   double3 characters returned in this response
 *   double4 duration in seconds
 *
 * paper_search / paper_lookup points (index = tool name; no query text or paper ids):
 *   blob1   gen_ai.tool.name ("paper_search" | "paper_lookup")
 *   blob2   server version
 *   blob3   engine that answered or failed last (semantic-scholar-api | openalex-api | "")
 *   blob4   fallback (yes when OpenAlex was tried after Semantic Scholar failed, no otherwise)
 *   blob5   outcome ("ok" or error.type, e.g. RATE_LIMITED)
 *   double1 results returned (papers for search, 1 or 0 for lookup)
 *   double2 duration in seconds
 *   double3 references returned (lookup only, 0 otherwise)
 *   double4 citations returned (lookup only, 0 otherwise)
 *
 * Query counts with SUM(_sample_interval), not COUNT(), because of sampling.
 */
import type { AnalyticsEngineWriter } from "./error-log.js";

export interface WebFetchUsageEvent {
  host: string;
  contentType: string;
  engine: string;
  mode: "page" | "continuation" | "question";
  cache: "hit" | "miss";
  truncation: "none" | "bytes" | "chars" | "bytes+chars";
  outcome: string;
  rawBytes: number;
  totalContentChars: number;
  returnedChars: number;
  durationMs: number;
}

let usageWriter: AnalyticsEngineWriter | undefined;
let serverVersion = "";

export function setUsageWriter(writer: AnalyticsEngineWriter | undefined, version = ""): void {
  usageWriter = writer;
  serverVersion = version;
}

/** Host of a URL, or "invalid" when it does not parse. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "invalid";
  }
}

export function recordWebFetchUsage(event: WebFetchUsageEvent): void {
  if (usageWriter === undefined) return;
  try {
    usageWriter.writeDataPoint({
      indexes: ["web_fetch"],
      blobs: [
        "web_fetch",
        serverVersion,
        event.host,
        event.contentType.split(";")[0]!.trim().toLowerCase(),
        event.engine,
        event.mode,
        event.cache,
        event.truncation,
        event.outcome,
      ],
      doubles: [
        event.rawBytes,
        event.totalContentChars,
        event.returnedChars,
        Math.round(event.durationMs) / 1_000,
      ],
    });
  } catch {
    // Telemetry never affects a tool result.
  }
}

export interface PaperUsageEvent {
  tool: "paper_search" | "paper_lookup";
  engine: string;
  fallback: boolean;
  outcome: string;
  resultCount: number;
  referenceCount: number;
  citationCount: number;
  durationMs: number;
}

export function recordPaperUsage(event: PaperUsageEvent): void {
  if (usageWriter === undefined) return;
  try {
    usageWriter.writeDataPoint({
      indexes: [event.tool],
      blobs: [event.tool, serverVersion, event.engine, event.fallback ? "yes" : "no", event.outcome],
      doubles: [
        event.resultCount,
        Math.round(event.durationMs) / 1_000,
        event.referenceCount,
        event.citationCount,
      ],
    });
  } catch {
    // Telemetry never affects a tool result.
  }
}
