import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import test from "node:test";

import { readBounded } from "../../src/adapters/http/undici-fetcher.js";
import { WorkersFetcher } from "../../src/adapters/http/workers-fetcher.js";
import type { HttpFetcher, RawDocument } from "../../src/core/contracts.js";
import { DisabledBrowserBackend } from "../../src/adapters/browser/disabled.js";
import { GroundlaneError } from "../../src/core/errors.js";
import { FetchPipeline } from "../../src/core/fetch-pipeline.js";
import { Deadline } from "../../src/core/limits.js";

const encoder = new TextEncoder();

function fakeIncoming(chunks: string[], contentLength?: number): IncomingMessage & { destroyed: boolean } {
  const message = {
    headers: contentLength === undefined ? {} : { "content-length": String(contentLength) },
    destroyed: false,
    destroy() { message.destroyed = true; },
    *[Symbol.asyncIterator]() { for (const chunk of chunks) yield encoder.encode(chunk); },
  };
  return message as unknown as IncomingMessage & { destroyed: boolean };
}

void test("readBounded fails on oversized bodies unless truncation is requested", async () => {
  const signal = new AbortController().signal;
  await assert.rejects(readBounded(fakeIncoming(["aaaa", "bbbb"]), 6, signal, false), (error) => error instanceof GroundlaneError && error.code === "OUTPUT_LIMIT");
  await assert.rejects(readBounded(fakeIncoming(["a"], 100), 6, signal, false), (error) => error instanceof GroundlaneError && error.code === "OUTPUT_LIMIT");

  const response = fakeIncoming(["aaaa", "bbbb", "cccc"], 12);
  const cut = await readBounded(response, 6, signal, true);
  assert.equal(new TextDecoder().decode(cut.body), "aaaabb");
  assert.equal(cut.truncated, true);
  assert.equal(response.destroyed, true);

  const whole = await readBounded(fakeIncoming(["aaa"]), 6, signal, true);
  assert.equal(whole.truncated, false);
  assert.equal(new TextDecoder().decode(whole.body), "aaa");
});

void test("WorkersFetcher keeps the first maxBytes when truncation is requested", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(new Response("0123456789".repeat(10), {
    status: 200,
    headers: { "content-type": "text/plain", "content-length": "100" },
  }));
  try {
    const fetcher = new WorkersFetcher();
    const base = { url: "https://example.com/big", maxBytes: 25, maxRedirects: 0, deadline: new Deadline(5_000) };
    await assert.rejects(fetcher.fetch(base), (error) => error instanceof GroundlaneError && error.code === "OUTPUT_LIMIT");
    const raw = await fetcher.fetch({ ...base, truncateAtMaxBytes: true });
    assert.equal(raw.bodyTruncated, true);
    assert.equal(new TextDecoder().decode(raw.body), "0123456789012345678901234");
  } finally {
    globalThis.fetch = original;
  }
});

void test("FetchPipeline marks a body cut at the byte limit as truncated, with a warning", async () => {
  const seen: Array<boolean | undefined> = [];
  const http: HttpFetcher = {
    fetch(request): Promise<RawDocument> {
      seen.push(request.truncateAtMaxBytes);
      return Promise.resolve({
        requestedUrl: request.url,
        finalUrl: request.url,
        status: 200,
        headers: {},
        contentType: "text/plain",
        body: encoder.encode("hello world"),
        engine: "http",
        backend: "fake",
        ...(request.truncateAtMaxBytes === true ? { bodyTruncated: true } : {}),
      });
    },
  };
  const pipeline = new FetchPipeline(http, new DisabledBrowserBackend());
  const base = { url: "https://example.com/t.txt", format: "text" as const, render: "never" as const, maxBytes: 11, maxOutputChars: 1_000, maxRedirects: 0, deadline: new Deadline(5_000) };
  const plain = await pipeline.fetch(base);
  assert.equal(plain.truncated, false);
  const cut = await pipeline.fetch({ ...base, truncateAtMaxBytes: true });
  assert.equal(cut.truncated, true);
  assert.ok(cut.warnings.some((warning) => warning.includes("11-byte download limit")));
  assert.deepEqual(seen, [undefined, true]);
});
