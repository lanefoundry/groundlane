import assert from "node:assert/strict";
import test from "node:test";

import type { FetchPipeline, FetchPipelineRequest, FetchPipelineResult } from "../../src/core/fetch-pipeline.js";
import { FetchContentCache } from "../../src/core/fetch-content-cache.js";
import { ConcurrencyLimiter } from "../../src/core/limits.js";
import { setUsageWriter } from "../../src/core/usage-log.js";
import { chunkContent, selectPassages, tokenize } from "../../src/core/passage-rank.js";
import { createWebFetchModule, pageContent } from "../../src/tools/web-fetch.js";

interface FetchData {
  content: string;
  continuation?: string;
  question?: string;
  passages?: Array<{ offset: number; chars: number; heading?: string; score: number }>;
  totalPassages?: number;
  cached: boolean;
  truncated: boolean;
  sourceTruncated: boolean;
  contentOffset: number;
  totalContentChars: number;
  nextContentOffset: number | null;
  contentHash: string;
  warnings: string[];
}
interface Envelope { ok: boolean; data?: FetchData; error?: { code?: string; hint?: { code?: string } } }

/** Fake pipeline serving `pages[url]`, truncated at the requested source bound like the real normalizer. */
function fakePipeline(pages: Record<string, string>) {
  const requests: FetchPipelineRequest[] = [];
  const pipeline = {
    fetch(request: FetchPipelineRequest): Promise<FetchPipelineResult> {
      requests.push(request);
      const full = Array.from(pages[request.url] ?? "");
      const content = full.slice(0, request.maxOutputChars).join("");
      return Promise.resolve({
        content,
        format: request.format,
        truncated: full.length > request.maxOutputChars,
        bytes: full.length,
        warnings: [],
        raw: {
          requestedUrl: request.url,
          finalUrl: request.url,
          status: 200,
          headers: {},
          contentType: "text/html",
          body: new Uint8Array(),
          engine: "http",
          backend: "fake",
        },
      });
    },
  };
  return { pipeline: pipeline as unknown as FetchPipeline, requests };
}

async function setup(pages: Record<string, string>, extra: { maxOutputChars?: number; maxSourceChars?: number } = {}) {
  const { pipeline, requests } = fakePipeline(pages);
  let call: ((input: Record<string, unknown>) => Promise<Envelope>) | undefined;
  const server = {
    registerTool(_name: string, config: { inputSchema: { parse(value: unknown): unknown } }, handler: (input: unknown, ctx: unknown) => Promise<{ structuredContent: Envelope }>) {
      // Parse through the real schema so defaults and refinements apply, as the SDK does.
      call = async (input) => {
        const parsed = config.inputSchema.parse(input);
        return (await handler(parsed, { mcpReq: {} })).structuredContent;
      };
    },
  };
  await createWebFetchModule({
    pipeline,
    limiter: new ConcurrencyLimiter(2, 2),
    requestTimeoutMs: 5_000,
    maxResponseBytes: 1_000_000,
    maxOutputChars: extra.maxOutputChars ?? 100_000,
    ...(extra.maxSourceChars === undefined ? {} : { maxSourceChars: extra.maxSourceChars }),
    cache: new FetchContentCache(),
  }).register(server as never);
  assert.ok(call);
  return { call, requests };
}

const article = [
  "# 臺灣",
  "",
  ...Array.from({ length: 40 }, (_, i) => `## 第 ${i} 節\n\n${"這是一段介紹地理與歷史的文字。".repeat(12)}\n`),
  "## 交通",
  "",
  "臺灣高速鐵路於 2007 年通車，連接臺北與高雄，全長約 350 公里。",
  "",
  ...Array.from({ length: 20 }, (_, i) => `## 附錄 ${i}\n\n${"其他補充資料。".repeat(20)}\n`),
].join("\n");
const URL_A = "https://example.com/a";

void test("web_fetch pages walk the whole content once, then serve continuations from cache", async () => {
  const { call, requests } = await setup({ [URL_A]: article });
  const pages: string[] = [];
  let first = await call({ url: URL_A, maxOutputChars: 1_000 });
  assert.equal(first.ok, true);
  let data = first.data!;
  assert.equal(data.cached, false);
  assert.match(data.continuation ?? "", new RegExp(`contentOffset=${data.nextContentOffset}.*expectedContentHash="${data.contentHash}"`, "u"));
  pages.push(data.content);
  while (data.nextContentOffset !== null) {
    first = await call({ url: URL_A, maxOutputChars: 1_000, contentOffset: data.nextContentOffset, expectedContentHash: data.contentHash });
    data = first.data!;
    assert.equal(data.cached, true);
    assert.ok(Array.from(data.content).length <= 1_000);
    pages.push(data.content);
  }
  assert.equal(pages.join(""), article);
  assert.equal(data.continuation, undefined);
  assert.equal(requests.length, 1, "continuation pages must not re-fetch while cached");
});

void test("web_fetch keeps more source than one response may carry, and reports a source cut", async () => {
  const long = "a".repeat(250_000);
  const { call, requests } = await setup({ [URL_A]: long }, { maxOutputChars: 100_000 });
  const page = (await call({ url: URL_A })).data!;
  assert.equal(requests[0]!.maxOutputChars, 1_000_000);
  assert.equal(requests[0]!.truncateAtMaxBytes, true);
  assert.equal(page.totalContentChars, 250_000);
  assert.equal(page.sourceTruncated, false);
  assert.equal(page.truncated, true);

  const capped = await setup({ [URL_A]: long }, { maxSourceChars: 200_000 });
  const cut = (await capped.call({ url: URL_A })).data!;
  assert.equal(cut.totalContentChars, 200_000);
  assert.equal(cut.sourceTruncated, true);
});

void test("web_fetch never returns more than the deployment output bound per response", async () => {
  const { call } = await setup({ [URL_A]: "b".repeat(50_000) }, { maxOutputChars: 5_000 });
  const page = (await call({ url: URL_A, maxOutputChars: 40_000 })).data!;
  assert.equal(page.content.length, 5_000);
});

void test("web_fetch rejects a stale hash after the source changed", async () => {
  const pages: Record<string, string> = { [URL_A]: "x".repeat(3_000) };
  const { call } = await setup(pages);
  const first = (await call({ url: URL_A, maxOutputChars: 1_000 })).data!;
  // A hash the cache does not hold forces a re-fetch, which now sees different content.
  pages[URL_A] = "y".repeat(3_000);
  const stale = await call({ url: URL_A, maxOutputChars: 1_000, contentOffset: 1_000, expectedContentHash: "f".repeat(64) });
  assert.equal(stale.ok, false);
  assert.equal(stale.error?.hint?.code, "fetch.content_changed");
  // The original hash is still served from cache with the original content.
  const cachedPage = (await call({ url: URL_A, maxOutputChars: 1_000, contentOffset: 1_000, expectedContentHash: first.contentHash })).data!;
  assert.equal(cachedPage.cached, true);
  assert.equal(cachedPage.content, "x".repeat(1_000));
});

void test("web_fetch question returns the relevant passage with its offset", async () => {
  const { call } = await setup({ [URL_A]: article });
  const result = (await call({ url: URL_A, question: "高鐵什麼時候通車？" })).data!;
  assert.equal(result.question, "高鐵什麼時候通車？");
  assert.ok(result.passages !== undefined && result.passages.length > 0);
  assert.match(result.content, /2007 年通車/u);
  const best = [...result.passages].sort((a, b) => b.score - a.score)[0]!;
  assert.equal(best.heading, "交通");
  assert.equal(Array.from(article).slice(best.offset, best.offset + best.chars).join("").includes("2007"), true);
  assert.equal(result.nextContentOffset, null);
  assert.equal(result.truncated, true);
  assert.match(result.continuation ?? "", /without question, plus contentOffset=<passage offset>/u);
  assert.ok(result.content.length < 15_000);
});

void test("web_fetch question with no match falls back to the first page with a warning", async () => {
  const { call } = await setup({ [URL_A]: article });
  const result = (await call({ url: URL_A, question: "quantum chromodynamics" })).data!;
  assert.equal(result.passages, undefined);
  assert.ok(result.warnings.some((warning) => warning.includes("No passage matched")));
  assert.equal(result.contentOffset, 0);
});

void test("web_fetch rejects question combined with contentOffset", async () => {
  const { call } = await setup({ [URL_A]: article });
  await assert.rejects(call({ url: URL_A, question: "高鐵", contentOffset: 10 }));
});

void test("pageContent ends pages on line boundaries and rejects out-of-range offsets", () => {
  const content = Array.from({ length: 50 }, (_, i) => `第 ${i} 行：${"台灣".repeat(20)}`).join("\n");
  let offset = 0;
  const pages: string[] = [];
  for (;;) {
    const page = pageContent(content, { offset, pageChars: 300 });
    pages.push(page.content);
    if (page.nextContentOffset === null) break;
    assert.ok(page.content.endsWith("\n"));
    offset = page.nextContentOffset;
  }
  assert.equal(pages.join(""), content);
  assert.throws(() => pageContent("abc", { offset: 4, pageChars: 10 }), /exceeds/u);
});

void test("pageContent never splits a surrogate pair", () => {
  const content = "a" + "😀".repeat(10);
  let offset = 0;
  const pages: string[] = [];
  for (;;) {
    const page = pageContent(content, { offset, pageChars: 4 });
    assert.doesNotMatch(page.content, /^[\udc00-\udfff]|[\ud800-\udbff]$/u);
    pages.push(page.content);
    if (page.nextContentOffset === null) break;
    offset = page.nextContentOffset;
  }
  assert.equal(pages.join(""), content);
});

void test("tokenize splits CJK into bigrams and keeps Latin words", () => {
  assert.deepEqual(tokenize("高鐵通車 in 2007, Taipei!"), ["高鐵", "鐵通", "通車", "in", "2007", "taipei"]);
  assert.deepEqual(tokenize("鐵"), ["鐵"]);
});

void test("chunkContent offsets map back to the original text", () => {
  const chunks = chunkContent(article);
  const characters = Array.from(article);
  for (const chunk of chunks) {
    assert.equal(characters.slice(chunk.offset, chunk.offset + Array.from(chunk.text).length).join(""), chunk.text);
  }
  assert.ok(chunks.every((chunk) => Array.from(chunk.text).length <= 1_600));
});

void test("selectPassages respects the character budget and passage count", () => {
  const selection = selectPassages(article, "地理 歷史", { maxPassages: 3, maxChars: 500 });
  assert.ok(selection.passages.length >= 1 && selection.passages.length <= 3);
  assert.ok(selection.passages.reduce((sum, passage) => sum + passage.chars, 0) <= 500);
  const offsets = selection.passages.map((passage) => passage.offset);
  assert.deepEqual(offsets, [...offsets].sort((a, b) => a - b));
});

void test("FetchContentCache expires entries and evicts by total size", () => {
  let now = 0;
  const cache = new FetchContentCache({ ttlMs: 1_000, maxEntries: 10, maxTotalChars: 10, now: () => now });
  const entry = (hash: string, content: string) => ({ content, contentHash: hash, meta: {
    finalUrl: "u", status: 200, contentType: "text/html", engine: "http" as const, backend: "b",
    format: "markdown" as const, truncated: false, bytes: 0, warnings: [],
  } });
  cache.set("k", entry("h1", "123456"));
  assert.equal(cache.get("k", "h1")?.content, "123456");
  assert.equal(cache.get("other", "h1"), undefined);
  cache.set("k", entry("h2", "abcdef"));
  assert.equal(cache.get("k", "h1"), undefined, "oldest entry evicted past maxTotalChars");
  assert.equal(cache.get("k", "h2")?.content, "abcdef");
  now = 1_000;
  assert.equal(cache.get("k", "h2"), undefined, "expired");
  assert.equal(cache.size, 0);
  cache.set("k", entry("big", "x".repeat(11)));
  assert.equal(cache.size, 0, "entries larger than the whole budget are not cached");
});

void test("web_fetch records one usage event per call, including failures", async () => {
  const points: Array<{ blobs?: readonly string[] }> = [];
  setUsageWriter({ writeDataPoint: (point?: { blobs?: readonly string[] }) => { points.push(point ?? {}); } });
  try {
    const { call } = await setup({ [URL_A]: "z".repeat(3_000) });
    const first = (await call({ url: URL_A, maxOutputChars: 1_000 })).data!;
    await call({ url: URL_A, maxOutputChars: 1_000, contentOffset: first.nextContentOffset, expectedContentHash: first.contentHash });
    await call({ url: URL_A, question: "zzz" });
    await call({ url: URL_A, maxOutputChars: 1_000, contentOffset: 1_000, expectedContentHash: "0".repeat(64) });
  } finally {
    setUsageWriter(undefined);
  }
  // blobs: tool, version, host, contentType, engine, mode, cache, truncation, outcome
  assert.deepEqual(points.map((point) => [point.blobs?.[2], point.blobs?.[5], point.blobs?.[6], point.blobs?.[8]]), [
    ["example.com", "page", "miss", "ok"],
    ["example.com", "continuation", "hit", "ok"],
    ["example.com", "question", "miss", "ok"],
    ["example.com", "continuation", "miss", "INVALID_INPUT"],
  ]);
});
