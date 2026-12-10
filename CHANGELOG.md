# Changelog

## Unreleased

- Deploys no longer return about a minute of 401s while the container rolls
  out. The rejection log added above showed the container refusing the
  Worker's internal context as `expired`: the Worker minted the 30-second
  context before waiting for a cold container to start, and the container
  allowed no clock skew on `iat`. The Worker now mints after the container is
  up, and the container tolerates 5 s of skew on `iat` (reported as
  `not_yet_valid` beyond that); expiry gets no allowance.
- The container now records why its listener rejected a request: a
  `container_auth_rejected` log line and a `groundlane_errors` row with tool
  `container_auth`, the auth profile as the stage and the reason code (for
  example `missing_bearer`, `missing_context`, `forged`) as the hint. Since
  `GROUNDLANE_INTERNAL_SIGNING_SECRET` was set, deploys show about a minute of
  401s while the container rolls out; this tells which side refused. No token,
  header or principal is recorded.
- The Node container converts fetched bodies of 64 KiB or more (HTML parse,
  Reader extraction, Markdown) on worker threads (at most 2, never more than
  `MAX_CONCURRENCY`). Converting a 1.1 MB page such as RFC 9110 took 0.6–1.2 s
  of synchronous CPU on a desktop core and stalled every concurrent request
  for that long; small pages fetched alongside it now finish in milliseconds.
  Output is unchanged; Lite mode still converts inline.
- `document_policy` now reports `runtime.cacheDisabledReason`
  (`config_disabled`, `missing_bindings` or `missing_signing_secret`) when
  `cacheEnabled` is false. Production had the document cache off for a long
  time because `GROUNDLANE_INTERNAL_SIGNING_SECRET` was never set, and the
  tool only said `cacheEnabled: false`. The Worker passes the reason to the
  container as `DOCUMENT_CACHE_DISABLED_REASON`; it names the missing input,
  never a secret value. A test now checks that `wrangler.jsonc` and
  `wrangler.staging.jsonc` turn the cache on once the secret is present.

- Lite mode now records tool errors in `groundlane_errors` through the
  `ERROR_LOG` binding, with the same row layout and 256-character message
  bound as the container. `wrangler.lite.jsonc` now binds both `ERROR_LOG`
  and `USAGE_LOG`; before, lite deploys wrote no usage points despite the
  `USAGE_LOG` support above. Without a binding nothing is written.
- `pnpm run` and `pnpm exec` now fail with `ERR_PNPM_VERIFY_DEPS_BEFORE_RUN`
  when `node_modules` no longer matches `pnpm-lock.yaml`
  (`verifyDepsBeforeRun: error` in `pnpm-workspace.yaml`). A stale checkout
  previously ran typecheck against old packages, such as
  `@cloudflare/workers-oauth-provider` 0.10.3 instead of 1.4.0, and reported
  misleading type errors. Run `pnpm install` to fix.
- `paper_search` and `paper_lookup` record usage points in `groundlane_usage`
  (index = tool name; blobs: tool, version, engine, fallback, outcome;
  doubles: results, seconds, references, citations). Lite mode now writes
  usage for `web_fetch` and the paper tools straight to the `USAGE_LOG` binding.
- A browser challenge wait bounded by the request deadline now always reports
  `DEADLINE_EXCEEDED`; a timer firing a few microseconds early could turn it
  into `UPSTREAM_ERROR` (about 2% of such timeouts).

- When OpenAlex answers `paper_lookup`, it now lists references (up to 100)
  and the 100 most-cited citing papers with titles, at one extra list call
  ($0.0001) each; either list is null if its call fails.

- `paper_search` and `paper_lookup` fall back to OpenAlex when Semantic Scholar
  is rate limited or failing; `engine` reports `openalex-api` for those
  results, which carry OpenAlex work ids (`W…`) and no TL;DR, references or
  citations. `paper_lookup` also accepts OpenAlex work ids. Set
  `OPENALEX_API_KEY` for a free key's $1/day budget; without it OpenAlex
  shares $0.10/day across everyone on the same egress IP.

- `paper_search` and `paper_lookup` fall back to OpenAlex when Semantic Scholar
  is rate limited or failing; `engine` reports `openalex-api` for those
  results, which carry OpenAlex work ids (`W…`) and no TL;DR, references or
  citations. `paper_lookup` also accepts OpenAlex work ids. Set
  `OPENALEX_API_KEY` for a free key's $1/day budget; without it OpenAlex
  shares $0.10/day across everyone on the same egress IP.
- `paper_lookup` and `paper_search` no longer fail whenever Semantic Scholar
  returns a numeric external id (`CorpusId`); Semantic Scholar calls are paced
  and 429s retried, and the Worker now passes `SEMANTIC_SCHOLAR_API_KEY`,
  `SEARCH_DAILY_REQUEST_BUDGETS` and other provider settings to the container.

- Error and usage telemetry now reach Workers Analytics Engine from the
  container. `wrangler.jsonc` binds `ERROR_LOG` (dataset `groundlane_errors`)
  and `USAGE_LOG` (dataset `groundlane_usage`); the container posts points to
  the Worker's `groundlane-telemetry.internal` outbound handler, which
  validates and writes them. Previously no binding existed, so production
  recorded no errors at all. `web_fetch` writes one usage point per call
  (host, content type, engine, mode, cache hit, truncation kind, outcome,
  bytes, characters, duration; never the full URL, query, or question); the
  layout is documented in `src/core/usage-log.ts`. Example:
  `SELECT blob8 AS truncation, SUM(_sample_interval) AS calls FROM groundlane_usage
  WHERE index1 = 'web_fetch' AND timestamp > NOW() - INTERVAL '30' DAY GROUP BY truncation`.
- `web_fetch` now returns content in pages (default 15,000 characters) instead
  of the whole page up to `MAX_OUTPUT_CHARS`, which overflowed MCP clients'
  tool-result limits. Responses carry `contentOffset`, `nextContentOffset`,
  `totalContentChars`, `contentHash`, `sourceTruncated`, and a plain-text
  `continuation` instruction; continuation calls pass `contentOffset` and
  `expectedContentHash` and are served from a 5-minute in-process cache
  (`cached: true`) when possible. Up to 1,000,000 characters of a page are kept
  for paging, so long pages are no longer cut at the per-response bound.
  Offsets are UTF-16 string indices and never split a surrogate pair.
- `web_fetch` no longer fails with `OUTPUT_LIMIT` when a page is larger than
  `MAX_RESPONSE_BYTES`: it reads the first `MAX_RESPONSE_BYTES`, sets
  `sourceTruncated`, and adds a warning. Other tools keep failing on oversized
  bodies (`HttpFetchRequest.truncateAtMaxBytes` is opt-in).
- `web_fetch` accepts `question` (and `maxPassages`) to return only the
  passages most relevant to a question, ranked locally with BM25 (CJK
  bigrams), each with its offset and heading.
- Added `document_compare` tool for structured block-level diffing of two
  documents (deterministic, no LLM or external API).
- Added `document_ocr` (OCR.space), `document_transcribe` (Workers AI Whisper),
  `document_convert` (anydoc WASM with optional CloudConvert fallback),
  `document_smart_parse` (auto-detect and route), `document_chunk` (hierarchical
  RAG chunking), `document_toc` (heading extraction), `document_archive_extract`
  (ZIP), `document_email_extract` (EML with recursive attachments),
  `document_table_extract` (spatial PDF table extraction), and
  `paper_search`/`paper_lookup` (Semantic Scholar).
- Added Hyperbrowser browser adapter, Crawl4AI content adapter, and SearXNG
  search adapter (all self-hosted/optional).
- Tool count is now 54 (was 53).
- Modern MCP requests with coherent routing headers but SEP-2575 `_meta`
  missing `_meta`/`protocolVersion`/`clientCapabilities` now fail with
  `-32602 Invalid params` (HTTP 400) instead of `-32020`; header/body
  routing drift and the legacy handshake keep `-32020`. Worker edge and
  Container agree; see `docs/verification/conformance-2026-07-28-2026-09-06.json`.
- Added optional private D1/R2 result storage with signed save/read/delete,
  streaming body caps, bounded reads and retryable scheduled cleanup.
- Connected enrolled normalized corpus text to `document_parse` and shared
  SQLite/remote cache invalidation on update/remove/delete.
- Added provider-neutral async document lifecycle with durable provider receipts,
  source snapshots and result artifacts. Actual provider/dispatcher wiring and
  live acceptance remain pending.

- Added an explicit dual-mode MCP migration path: frozen `2025-11-25`
  compatibility plus opt-in `2026-07-28` discovery, routing validation,
  request-scoped catalogs, multi-round requests, and Tasks extension handling.
- Added durable MCP Tasks over SQLite and Worker-edge D1, with explicit fallback
  tools, ownership and credential binding, reconnect, bounded polling, and
  receipt-journaled updates plus conservative, acknowledgment-bound
  cancellation reporting.
- Added the conditional Cloudflare document upload path: credential-bound D1
  intents, direct single-PUT R2 handoff, verified immutable source
  `ArtifactRef`, a body-bound Worker-to-Container parser bridge, and bounded
  hourly staging/final cleanup with logical revocation before byte deletion.
  The new `document_artifact_delete` tool and expiry cleanup also revoke all
  document-cache bindings registered for that source.
- Added private two-phase Container-to-Worker document-cache composition over
  D1 metadata and R2 immutable payloads, with credential-scoped source
  bindings, source-expiry caps, bounded hourly cleanup, and fail-open errors.
- Added the opt-in self-hosted durable corpus composition over revision-fenced
  SQLite manifests, immutable normalized source blobs, and a rebuildable
  derived index, including restart, ACL/tenant/credential isolation, expiry,
  removal, and retryable deletion semantics.
- Added D1 managed credentials and the admin-only credential lifecycle/API.

These features have deterministic local coverage. Modern-protocol production
enablement, official conformance, controlled Cloudflare upload/Tasks smokes,
deployed upload/cache cleanup verification, a Cloudflare corpus backend, and Claude/Codex/Cursor transcripts remain
release gates; this entry does not claim those gates have passed.
