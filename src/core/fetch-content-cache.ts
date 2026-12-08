/**
 * Short-lived, in-process cache of fetched page content, so web_fetch
 * continuation pages and follow-up questions do not re-download the URL.
 *
 * Entries are looked up by the content hash a previous response returned, plus
 * the request options that shaped the content. Only a caller that already holds
 * that hash can hit an entry, so the cache never reveals what others fetched.
 */

export interface CachedFetch {
  content: string;
  contentHash: string;
  /** Everything else the response needs, minus the raw body. */
  meta: {
    finalUrl: string;
    status: number;
    contentType: string;
    engine: "http" | "reader" | "browser";
    backend: string;
    blockedSubrequests?: number;
    /** The download was cut at the byte limit (RawDocument.bodyTruncated). */
    bodyTruncated?: boolean;
    title?: string;
    description?: string;
    author?: string;
    publishedAt?: string;
    format: "markdown" | "text" | "html";
    truncated: boolean;
    bytes: number;
    warnings: string[];
    fallbackReason?: string;
  };
}

interface Entry {
  value: CachedFetch;
  chars: number;
  expiresAt: number;
}

export interface FetchContentCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  /** Upper bound on the summed content length of all entries. */
  maxTotalChars?: number;
  now?: () => number;
}

export class FetchContentCache {
  private readonly entries = new Map<string, Entry>();
  private totalChars = 0;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxTotalChars: number;
  private readonly now: () => number;

  constructor(options: FetchContentCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
    this.maxEntries = options.maxEntries ?? 64;
    this.maxTotalChars = options.maxTotalChars ?? 8_000_000;
    this.now = options.now ?? Date.now;
  }

  get(requestKey: string, contentHash: string): CachedFetch | undefined {
    const key = `${contentHash}\u0000${requestKey}`;
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.delete(key, entry);
      return undefined;
    }
    // Refresh recency for LRU eviction; the expiry stays fixed from the fetch.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(requestKey: string, value: CachedFetch): void {
    const chars = value.content.length;
    if (chars > this.maxTotalChars) return;
    const key = `${value.contentHash}\u0000${requestKey}`;
    const existing = this.entries.get(key);
    if (existing !== undefined) this.delete(key, existing);
    this.entries.set(key, { value, chars, expiresAt: this.now() + this.ttlMs });
    this.totalChars += chars;
    for (const [oldKey, oldEntry] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.totalChars <= this.maxTotalChars) break;
      this.delete(oldKey, oldEntry);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  private delete(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.totalChars -= entry.chars;
  }
}
