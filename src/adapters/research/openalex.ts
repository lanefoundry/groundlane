import { GroundlaneError } from "../../core/errors.js";
import type { PaperMetadata, PaperSearchResult } from "./semantic-scholar.js";

const ORIGIN = "https://api.openalex.org";

/** Root-level fields requested from /works; `select` keeps responses small. */
const WORK_FIELDS = [
  "id", "display_name", "publication_year", "cited_by_count", "ids",
  "primary_location", "best_oa_location", "authorships",
  "abstract_inverted_index", "topics",
].join(",");

const MAX_RETRY_WAIT_MS = 2_000;

/** References and citations listed per lookup: one 100-result list call each. */
const MAX_LINKED_WORKS = 100;

function failure(
  code: "UPSTREAM_ERROR" | "INVALID_INPUT" | "RATE_LIMITED",
  message: string,
): GroundlaneError {
  return new GroundlaneError(code, "paper-search", message, code === "RATE_LIMITED");
}

export interface OpenAlexOptions {
  apiKey?: string | undefined;
  timeoutMs?: number | undefined;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ms <= 0) { resolve(); return; }
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = (): void => { clearTimeout(timer); reject(signal.reason as Error); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Maps a paper_lookup id to an OpenAlex work path, or undefined when OpenAlex
 * cannot resolve it (Semantic Scholar hashes and corpus ids).
 */
export function openAlexWorkPath(paperId: string): string | undefined {
  const id = paperId.trim();
  if (/^W\d+$/iu.test(id)) return `/works/${id.toUpperCase()}`;
  const openAlexUrl = /^https?:\/\/openalex\.org\/(W\d+)$/iu.exec(id);
  if (openAlexUrl) return `/works/${openAlexUrl[1]!.toUpperCase()}`;
  const arxiv = /^arxiv:\s*(.+)$/iu.exec(id);
  if (arxiv) return `/works/doi:10.48550/arXiv.${encodeURIComponent(arxiv[1]!.trim().replace(/v\d+$/u, ""))}`;
  const doi = /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/\S+)$/iu.exec(id);
  if (doi) return `/works/doi:${doi[1]!.split("/").map(encodeURIComponent).join("/")}`;
  return undefined;
}

/** Academic paper metadata from OpenAlex, shaped like the Semantic Scholar results. */
export class OpenAlexProvider {
  readonly providerId = "openalex";
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(options?: OpenAlexOptions) {
    this.apiKey = options?.apiKey;
    this.timeoutMs = options?.timeoutMs ?? 15_000;
    this.fetchImpl = options?.fetch ?? ((input, init) => fetch(input, init));
    this.now = options?.now ?? Date.now;
    this.sleep = options?.sleep ?? abortableSleep;
  }

  async search(query: string, signal: AbortSignal, limit = 10, offset = 0): Promise<PaperSearchResult> {
    if (!query.trim()) throw failure("INVALID_INPUT", "Search query is required");
    const size = Math.min(Math.max(limit, 1), 100);
    // OpenAlex pages by number. An offset on a page boundary takes one call; otherwise read
    // the (at most two) 100-result pages that cover the requested window.
    const pageSize = offset % size === 0 ? size : 100;
    const firstPage = Math.floor(offset / pageSize) + 1;
    const lastPage = Math.floor((offset + size - 1) / pageSize) + 1;
    const works: unknown[] = [];
    let total = 0;
    for (let page = firstPage; page <= lastPage; page += 1) {
      const params = new URLSearchParams({
        search: query.trim(),
        per_page: String(pageSize),
        page: String(page),
        select: WORK_FIELDS,
      });
      const body = await this.request(`${ORIGIN}/works?${params.toString()}`, signal) as {
        meta?: { count?: unknown };
        results?: unknown[];
      };
      if (typeof body.meta?.count === "number") total = body.meta.count;
      works.push(...(body.results ?? []));
    }
    const start = offset - (firstPage - 1) * pageSize;
    return {
      papers: works.slice(start, start + size).map(normalizeWork),
      total,
      engine: "openalex-api",
    };
  }

  async getPaper(paperId: string, signal: AbortSignal): Promise<PaperMetadata> {
    const path = openAlexWorkPath(paperId);
    if (path === undefined) {
      throw failure("INVALID_INPUT", "OpenAlex accepts OpenAlex work ids (W…), DOIs and arXiv ids");
    }
    const params = new URLSearchParams({ select: `${WORK_FIELDS},referenced_works` });
    const work = await this.request(`${ORIGIN}${path}?${params.toString()}`, signal);
    const paper = normalizeWork(work);
    if (paper.paperId === "") return paper;
    const referenced = (Array.isArray(record(work)?.referenced_works) ? record(work)!.referenced_works as unknown[] : [])
      .map(shortId)
      .filter((id): id is string => id !== null && /^W\d+$/u.test(id))
      .slice(0, MAX_LINKED_WORKS);
    // Titles cost one list call each ($0.0001); a failure leaves that list null rather than failing the lookup.
    const [references, citations] = await Promise.all([
      referenced.length === 0
        ? Promise.resolve([])
        : this.linkedWorks(`openalex_id:${referenced.join("|")}`, undefined, signal).catch(() => null),
      this.linkedWorks(`cites:${paper.paperId}`, "cited_by_count:desc", signal).catch(() => null),
    ]);
    // List results come back in relevance order; keep the work's own reference order.
    const order = new Map(referenced.map((id, index) => [id, index]));
    references?.sort((a, b) => (order.get(a.paperId) ?? 0) - (order.get(b.paperId) ?? 0));
    return { ...paper, references, citations };
  }

  /** Ids and titles of up to MAX_LINKED_WORKS works matching an OpenAlex filter. */
  private async linkedWorks(
    filter: string,
    sort: string | undefined,
    signal: AbortSignal,
  ): Promise<{ paperId: string; title: string }[]> {
    const params = new URLSearchParams({
      filter,
      select: "id,display_name",
      per_page: String(MAX_LINKED_WORKS),
      ...(sort === undefined ? {} : { sort }),
    });
    const body = await this.request(`${ORIGIN}/works?${params.toString()}`, signal) as { results?: unknown[] };
    return (body.results ?? []).flatMap((raw) => {
      const work = record(raw);
      const paperId = shortId(work?.id);
      const title = str(work?.display_name);
      return paperId === null || title === null ? [] : [{ paperId, title }];
    });
  }

  private async request(url: string, signal: AbortSignal): Promise<unknown> {
    const deadline = this.now() + this.timeoutMs;
    let useKey = this.apiKey !== undefined;
    let response: Response;
    for (let attempt = 0; ; attempt += 1) {
      const remaining = deadline - this.now();
      if (remaining <= 0) throw failure("RATE_LIMITED", "OpenAlex rate limit exceeded");
      const target = new URL(url);
      if (useKey) target.searchParams.set("api_key", this.apiKey!);
      try {
        response = await this.fetchImpl(target, {
          headers: { "user-agent": "Groundlane/0.1.0", accept: "application/json" },
          signal: AbortSignal.any([signal, AbortSignal.timeout(remaining)]),
        });
      } catch {
        signal.throwIfAborted();
        throw failure("UPSTREAM_ERROR", "OpenAlex request failed");
      }
      // A key whose email is not yet verified is refused; the keyless budget still works.
      if (response.status === 403 && useKey) {
        void response.body?.cancel().catch(() => undefined);
        useKey = false;
        continue;
      }
      if (response.status !== 429) break;
      const reason = await response.json().then(
        (body: unknown) => (body as { reason?: unknown }).reason,
        () => undefined,
      );
      const seconds = Number(response.headers.get("retry-after"));
      const wait = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : 1_000;
      // A spent daily budget resets at midnight UTC: retrying cannot help.
      if (reason === "daily_budget" || attempt >= 1 || wait > MAX_RETRY_WAIT_MS || this.now() + wait >= deadline) {
        throw failure("RATE_LIMITED", reason === "daily_budget"
          ? "OpenAlex daily budget is spent; it resets at midnight UTC"
          : "OpenAlex rate limit exceeded");
      }
      await this.sleep(wait, signal);
    }

    if (response.status === 404) throw failure("INVALID_INPUT", "Paper not found");
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw failure("UPSTREAM_ERROR", `OpenAlex returned HTTP ${response.status}`);
    }
    try {
      return await response.json();
    } catch {
      throw failure("UPSTREAM_ERROR", "OpenAlex returned malformed JSON");
    }
  }
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** "https://openalex.org/W123" → "W123". */
function shortId(value: unknown): string | null {
  const id = str(value);
  return id === null ? null : id.replace(/^https?:\/\/openalex\.org\//u, "");
}

/** OpenAlex stores abstracts as word → positions; rebuild the text. */
export function abstractFromInvertedIndex(index: unknown): string | null {
  const entries = record(index);
  if (entries === null) return null;
  const words: string[] = [];
  for (const [word, positions] of Object.entries(entries)) {
    if (!Array.isArray(positions)) continue;
    for (const position of positions) {
      if (Number.isInteger(position) && position >= 0 && position < 100_000) words[position as number] = word;
    }
  }
  const text = words.filter((word) => word !== undefined).join(" ");
  return text.length > 0 ? text : null;
}

function externalIds(ids: Record<string, unknown> | null): Record<string, string> | null {
  if (ids === null) return null;
  const out: Record<string, string> = {};
  const openalex = shortId(ids.openalex);
  if (openalex !== null) out.OpenAlex = openalex;
  const doi = str(ids.doi)?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "");
  if (doi) out.DOI = doi;
  const arxiv = str(ids.arxiv)?.replace(/^https?:\/\/arxiv\.org\/abs\//iu, "")
    ?? /^10\.48550\/arxiv\.(.+)$/iu.exec(doi ?? "")?.[1];
  if (arxiv) out.ArXiv = arxiv;
  const mag = ids.mag;
  if (typeof mag === "string" || typeof mag === "number") out.MAG = String(mag);
  const pmid = str(ids.pmid)?.replace(/^https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\//iu, "").replace(/\/$/u, "");
  if (pmid) out.PubMed = pmid;
  const pmcid = str(ids.pmcid)?.replace(/^https?:\/\/www\.ncbi\.nlm\.nih\.gov\/pmc\/articles\//iu, "").replace(/\/$/u, "");
  if (pmcid) out.PubMedCentral = pmcid;
  return out;
}

export function normalizeWork(raw: unknown): PaperMetadata {
  const work = record(raw) ?? {};
  const paperId = shortId(work.id) ?? "";
  const fields = Array.isArray(work.topics)
    ? [...new Set(work.topics
      .map((topic) => str(record(record(topic)?.field)?.display_name))
      .filter((name): name is string => name !== null))]
    : [];
  return {
    paperId,
    title: str(work.display_name) ?? "",
    abstract: abstractFromInvertedIndex(work.abstract_inverted_index),
    year: typeof work.publication_year === "number" ? work.publication_year : null,
    venue: str(record(record(work.primary_location)?.source)?.display_name),
    citationCount: typeof work.cited_by_count === "number" ? work.cited_by_count : null,
    authors: Array.isArray(work.authorships)
      ? work.authorships.flatMap((authorship) => {
        const author = record(record(authorship)?.author);
        const name = str(author?.display_name);
        return name === null ? [] : [{ name, authorId: shortId(author?.id) }];
      })
      : [],
    tldr: null,
    externalIds: externalIds(record(work.ids)),
    url: paperId === "" ? "" : `https://openalex.org/${paperId}`,
    openAccessPdf: str(record(work.best_oa_location)?.pdf_url),
    fieldsOfStudy: fields.length > 0 ? fields : null,
    // Search results leave these out; getPaper fills them with extra list calls.
    references: null,
    citations: null,
  };
}
