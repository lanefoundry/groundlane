import { GroundlaneError } from "../../core/errors.js";

const ORIGIN = "https://api.semanticscholar.org/graph/v1";

export interface PaperMetadata {
  readonly paperId: string;
  readonly title: string;
  readonly abstract: string | null;
  readonly year: number | null;
  readonly venue: string | null;
  readonly citationCount: number | null;
  readonly authors: readonly { readonly name: string; readonly authorId: string | null }[];
  readonly tldr: string | null;
  readonly externalIds: Readonly<Record<string, string>> | null;
  readonly url: string;
  readonly openAccessPdf: string | null;
  readonly fieldsOfStudy: readonly string[] | null;
  readonly references: readonly { readonly paperId: string; readonly title: string }[] | null;
  readonly citations: readonly { readonly paperId: string; readonly title: string }[] | null;
}

export interface PaperSearchResult {
  readonly papers: readonly PaperMetadata[];
  readonly total: number;
  readonly engine: string;
}

function failure(
  code: "UPSTREAM_ERROR" | "INVALID_INPUT" | "RATE_LIMITED",
  message: string,
): GroundlaneError {
  return new GroundlaneError(code, "paper-search", message, code === "RATE_LIMITED");
}

const PAPER_FIELDS = [
  "paperId", "title", "abstract", "year", "venue",
  "citationCount", "authors", "tldr", "externalIds",
  "url", "openAccessPdf", "fieldsOfStudy",
  "references.paperId", "references.title",
  "citations.paperId", "citations.title",
].join(",");

const SEARCH_FIELDS = [
  "paperId", "title", "abstract", "year", "venue",
  "citationCount", "authors", "tldr", "externalIds",
  "url", "openAccessPdf", "fieldsOfStudy",
].join(",");

/**
 * Semantic Scholar limits: unauthenticated requests share one pool across all
 * users and are throttled under load; an API key starts at 1 request/second on
 * all endpoints (https://www.semanticscholar.org/product/api). Calls are spaced
 * per process accordingly, and a 429 is retried after Retry-After or a backoff
 * while the call's time budget allows.
 */
const KEYED_INTERVAL_MS = 1_100;
const KEYLESS_INTERVAL_MS = 250;
const MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 10_000;

/** Spaces calls so at most one starts per interval. Shared by every provider instance in a process. */
export class RequestPacer {
  private nextSlotAt = 0;

  /** Milliseconds the caller must wait before its call may start. */
  reserve(now: number, intervalMs: number): number {
    const start = Math.max(now, this.nextSlotAt);
    this.nextSlotAt = start + intervalMs;
    return start - now;
  }
}

const sharedPacer = new RequestPacer();

export interface SemanticScholarOptions {
  apiKey?: string | undefined;
  timeoutMs?: number | undefined;
  fetch?: typeof fetch;
  pacer?: RequestPacer;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** 429 retries before giving up. Default 2; 0 when another source can answer instead. */
  maxRetries?: number;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ms <= 0) { resolve(); return; }
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = (): void => { clearTimeout(timer); reject(signal.reason as Error); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Retry-After in milliseconds (seconds or HTTP date), or undefined. */
function retryAfterMs(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export class SemanticScholarProvider {
  readonly providerId = "semantic-scholar";
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly pacer: RequestPacer;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly maxRetries: number;

  constructor(options?: SemanticScholarOptions) {
    this.apiKey = options?.apiKey;
    this.timeoutMs = options?.timeoutMs ?? 15_000;
    this.fetchImpl = options?.fetch ?? ((input, init) => fetch(input, init));
    this.pacer = options?.pacer ?? sharedPacer;
    this.now = options?.now ?? Date.now;
    this.sleep = options?.sleep ?? abortableSleep;
    this.maxRetries = options?.maxRetries ?? MAX_RETRIES;
  }

  async search(
    query: string,
    signal: AbortSignal,
    limit: number = 10,
    offset: number = 0,
  ): Promise<PaperSearchResult> {
    if (!query.trim()) throw failure("INVALID_INPUT", "Search query is required");

    const params = new URLSearchParams({
      query: query.trim(),
      limit: String(Math.min(limit, 100)),
      offset: String(offset),
      fields: SEARCH_FIELDS,
    });

    const url = `${ORIGIN}/paper/search?${params.toString()}`;
    const body = await this.request(url, signal);
    const data = body as { total?: number; data?: unknown[] };

    return {
      papers: (data.data ?? []).map(normalizePaper),
      total: typeof data.total === "number" ? data.total : 0,
      engine: "semantic-scholar-api",
    };
  }

  async getPaper(
    paperId: string,
    signal: AbortSignal,
  ): Promise<PaperMetadata> {
    if (!paperId.trim()) throw failure("INVALID_INPUT", "Paper ID is required");

    const url = `${ORIGIN}/paper/${encodeURIComponent(paperId.trim())}?fields=${PAPER_FIELDS}`;
    const body = await this.request(url, signal);
    return normalizePaper(body);
  }

  private async request(url: string, signal: AbortSignal): Promise<unknown> {
    const deadline = this.now() + this.timeoutMs;
    const interval = this.apiKey === undefined ? KEYLESS_INTERVAL_MS : KEYED_INTERVAL_MS;
    let response: Response;
    for (let attempt = 0; ; attempt += 1) {
      await this.sleep(this.pacer.reserve(this.now(), interval), signal);
      const remaining = deadline - this.now();
      if (remaining <= 0) throw failure("RATE_LIMITED", "Semantic Scholar rate limit exceeded");
      try {
        response = await this.fetchImpl(url, {
          headers: {
            "user-agent": "Groundlane/0.1.0",
            ...(this.apiKey === undefined ? {} : { "x-api-key": this.apiKey }),
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(remaining)]),
        });
      } catch {
        signal.throwIfAborted();
        throw failure("UPSTREAM_ERROR", "Semantic Scholar request failed");
      }
      if (response.status !== 429) break;
      void response.body?.cancel().catch(() => undefined);
      // Honor the server's requested wait; if it is too long for this call, give up rather than retry early.
      const wait = retryAfterMs(response.headers.get("retry-after"), this.now()) ?? 1_000 * 2 ** attempt;
      if (attempt >= this.maxRetries || wait > MAX_RETRY_WAIT_MS || this.now() + wait >= deadline) {
        throw failure("RATE_LIMITED", this.apiKey === undefined
          ? "Semantic Scholar rate limit exceeded (no API key: requests share the public unauthenticated pool)"
          : "Semantic Scholar rate limit exceeded");
      }
      await this.sleep(wait, signal);
    }

    if (response.status === 404) throw failure("INVALID_INPUT", "Paper not found");
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw failure("UPSTREAM_ERROR", `Semantic Scholar returned HTTP ${response.status}`);
    }

    try {
      return await response.json();
    } catch {
      throw failure("UPSTREAM_ERROR", "Semantic Scholar returned malformed JSON");
    }
  }
}

function normalizePaper(raw: unknown): PaperMetadata {
  const p = raw as Record<string, unknown>;
  return {
    paperId: str(p.paperId) ?? "",
    title: str(p.title) ?? "",
    abstract: str(p.abstract),
    year: typeof p.year === "number" ? p.year : null,
    venue: str(p.venue),
    citationCount: typeof p.citationCount === "number" ? p.citationCount : null,
    authors: Array.isArray(p.authors)
      ? p.authors.map((a: Record<string, unknown>) => ({
          name: str(a.name) ?? "",
          authorId: str(a.authorId),
        }))
      : [],
    tldr: p.tldr !== null && typeof p.tldr === "object" && p.tldr !== undefined
      ? str((p.tldr as Record<string, unknown>).text)
      : null,
    externalIds: p.externalIds !== null && typeof p.externalIds === "object"
      ? normalizeExternalIds(p.externalIds as Record<string, unknown>)
      : null,
    url: str(p.url) ?? "",
    openAccessPdf: p.openAccessPdf !== null && typeof p.openAccessPdf === "object" && p.openAccessPdf !== undefined
      ? str((p.openAccessPdf as Record<string, unknown>).url)
      : null,
    fieldsOfStudy: Array.isArray(p.fieldsOfStudy) ? p.fieldsOfStudy.filter((f): f is string => typeof f === "string") : null,
    references: Array.isArray(p.references)
      ? p.references.map((r: Record<string, unknown>) => ({ paperId: str(r.paperId) ?? "", title: str(r.title) ?? "" }))
      : null,
    citations: Array.isArray(p.citations)
      ? p.citations.map((c: Record<string, unknown>) => ({ paperId: str(c.paperId) ?? "", title: str(c.title) ?? "" }))
      : null,
  };
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** Semantic Scholar returns some ids as numbers (e.g. CorpusId); the output schema promises strings. */
function normalizeExternalIds(raw: Record<string, unknown>): Readonly<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") ids[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) ids[key] = String(value);
  }
  return ids;
}
