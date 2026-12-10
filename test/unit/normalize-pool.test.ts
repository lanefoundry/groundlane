import assert from "node:assert/strict";
import test from "node:test";
import { NormalizeWorkerPool } from "../../src/container/normalize-pool.js";
import type { BrowserBackend, ExtractMode, FetchFormat, HttpFetcher, RawDocument } from "../../src/core/contracts.js";
import { GroundlaneError } from "../../src/core/errors.js";
import { FetchPipeline } from "../../src/core/fetch-pipeline.js";
import { Deadline } from "../../src/core/limits.js";
import { normalizeDocument } from "../../src/core/normalize-document.js";

const url = "https://example.com/spec";

function largeHtml(sections: number): string {
  const parts: string[] = [];
  for (let index = 0; index < sections; index += 1) {
    parts.push(
      `<section id="s${index}"><h2>${index}. Section with <code>code</code> &amp; entities</h2>`,
      `<p>Paragraph ${index} explains <a href="/ref/${index}">a relative link</a>, <em>emphasis</em> and <strong>strong text</strong> in a long sentence that keeps going so readability scores it as content.</p>`,
      `<ul><li>first item ${index}</li><li>second item with <a href="https://other.example/${index}">absolute link</a></li></ul>`,
      `<pre>  preformatted ${index}\n    indented line</pre>`,
      `<table><tr><th>Key</th><th>Value</th></tr><tr><td>k${index}</td><td>v${index}</td></tr></table></section>`,
    );
  }
  return `<!doctype html><html><head><title>Large spec</title><meta name="description" content="A large page"><script>var x = 1;</script></head><body><nav><a href="/">Home</a></nav><article><h1>Large spec</h1>${parts.join("")}</article><footer>footer</footer></body></html>`;
}

function rawDocument(html: string): RawDocument {
  return { requestedUrl: url, finalUrl: url, status: 200, headers: {}, contentType: "text/html; charset=utf-8", body: new TextEncoder().encode(html), engine: "http", backend: "direct" };
}

const cases: Array<{ format: FetchFormat; extract: ExtractMode; selector?: string }> = [
  { format: "markdown", extract: "article" },
  { format: "markdown", extract: "full" },
  { format: "text", extract: "article" },
  { format: "html", extract: "article" },
  { format: "markdown", extract: "article", selector: "#s3" },
];

void test("NormalizeWorkerPool returns the same document as inline normalizeDocument", async () => {
  const pool = new NormalizeWorkerPool({ size: 2, minBytes: 1 });
  try {
    const raw = rawDocument(largeHtml(150));
    assert.ok(raw.body.byteLength > 64 * 1024);
    for (const { format, extract, selector } of cases) {
      const expected = normalizeDocument(raw, format, 2_000_000, selector, extract);
      const actual = await pool.normalize(raw, format, 2_000_000, selector, extract);
      assert.deepStrictEqual(actual, expected, `${format}/${extract}/${selector ?? "-"}`);
    }
    // The caller's body is left intact for later fallback checks.
    assert.equal(new TextDecoder().decode(raw.body), largeHtml(150));
    const truncated = await pool.normalize(raw, "markdown", 1_000);
    assert.deepStrictEqual(truncated, normalizeDocument(raw, "markdown", 1_000));
  } finally {
    await pool.close();
  }
});

void test("NormalizeWorkerPool keeps the event loop free while converting a large page", async () => {
  const pool = new NormalizeWorkerPool({ size: 1, minBytes: 1 });
  try {
    const raw = rawDocument(largeHtml(600));
    const order: string[] = [];
    const timer = new Promise<void>((resolve) => setTimeout(() => { order.push("timer"); resolve(); }, 5));
    const conversion = pool.normalize(raw, "markdown", 5_000_000).then(() => { order.push("conversion"); });
    await Promise.all([timer, conversion]);
    assert.deepStrictEqual(order, ["timer", "conversion"]);
  } finally {
    await pool.close();
  }
});

void test("NormalizeWorkerPool rebuilds selector errors with their code, stage and hint", async () => {
  const pool = new NormalizeWorkerPool({ size: 1, minBytes: 1 });
  try {
    const raw = rawDocument(largeHtml(50));
    const inline = (() => { try { normalizeDocument(raw, "markdown", 10_000, "#missing"); } catch (error) { return error; } return undefined; })();
    assert.ok(inline instanceof GroundlaneError);
    await assert.rejects(pool.normalize(raw, "markdown", 10_000, "#missing"), (error: unknown) => {
      assert.ok(error instanceof GroundlaneError);
      assert.equal(error.code, inline.code);
      assert.equal(error.stage, inline.stage);
      assert.equal(error.message, inline.message);
      assert.deepStrictEqual(error.hint, inline.hint);
      return true;
    });
  } finally {
    await pool.close();
  }
});

void test("FetchPipeline still falls back to the browser on an unmet selector through the pool", async () => {
  const pool = new NormalizeWorkerPool({ size: 1, minBytes: 1 });
  try {
    let browserCalls = 0;
    const http: HttpFetcher = { fetch: () => Promise.resolve(rawDocument(largeHtml(50))) };
    const browser: BrowserBackend = {
      ready: () => Promise.resolve(true),
      fetch: () => { browserCalls += 1; return Promise.resolve({ ...rawDocument("<html><body><div id=\"missing\">found</div></body></html>"), engine: "browser", backend: "browser" }); },
    };
    const result = await new FetchPipeline(http, browser, undefined, undefined, undefined, pool.normalize).fetch({
      url, format: "text", render: "auto", selector: "#missing", maxBytes: 1_000_000, maxOutputChars: 10_000, maxRedirects: 3, deadline: new Deadline(10_000),
    });
    assert.equal(browserCalls, 1);
    assert.equal(result.fallbackReason, "selector_unmet");
    assert.equal(result.content, "found");
  } finally {
    await pool.close();
  }
});

void test("NormalizeWorkerPool converts small bodies inline without starting a worker", async () => {
  const pool = new NormalizeWorkerPool({ size: 1, workerUrl: new URL("data:text/javascript,process.exit(9)") });
  try {
    const raw = rawDocument("<html><head><title>Small</title></head><body><p>hello</p></body></html>");
    assert.deepStrictEqual(await pool.normalize(raw, "markdown", 1_000), normalizeDocument(raw, "markdown", 1_000));
  } finally {
    await pool.close();
  }
});

void test("NormalizeWorkerPool rejects a task whose worker dies and recovers for the next one", async () => {
  const pool = new NormalizeWorkerPool({ size: 1, minBytes: 1, workerUrl: new URL("data:text/javascript,process.exit(9)") });
  try {
    const raw = rawDocument(largeHtml(5));
    await assert.rejects(pool.normalize(raw, "markdown", 1_000), (error: unknown) => {
      assert.ok(error instanceof GroundlaneError);
      assert.equal(error.code, "UPSTREAM_ERROR");
      assert.equal(error.stage, "normalize");
      return true;
    });
    await assert.rejects(pool.normalize(raw, "markdown", 1_000), GroundlaneError);
  } finally {
    await pool.close();
  }
});
