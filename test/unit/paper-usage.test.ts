import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "../../src/config.js";
import { ConcurrencyLimiter } from "../../src/core/limits.js";
import { recordPaperUsage, setUsageWriter } from "../../src/core/usage-log.js";
import { createLiteGroundlaneServices } from "../../src/lite-composition.js";
import { MCP_SERVER_INFO } from "../../src/mcp/server.js";
import { createPaperSearchModule } from "../../src/tools/paper-search.js";

type Point = { blobs?: readonly string[]; doubles?: readonly number[]; indexes?: readonly string[] };
type Handler = (input: Record<string, unknown>, ctx: { mcpReq: { signal: AbortSignal } }) => Promise<unknown>;

function capture(version = "9.9.9") {
  const points: Point[] = [];
  setUsageWriter({ writeDataPoint: (point?: Point) => { points.push(point ?? {}); } }, version);
  return points;
}

function handlers(): Map<string, Handler> {
  const map = new Map<string, Handler>();
  const server = { registerTool: (name: string, _definition: unknown, handler: Handler) => { map.set(name, handler); } };
  void createPaperSearchModule({ limiter: new ConcurrencyLimiter(2, 2), requestTimeoutMs: 5_000, maxOutputChars: 10_000 })
    .register(server as never);
  return map;
}

const ctx = { mcpReq: { signal: new AbortController().signal } };
const WORK = { id: "https://openalex.org/W1", display_name: "A work", ids: { openalex: "https://openalex.org/W1" } };

/** Routes fetch by host: Semantic Scholar and OpenAlex each get their own responder. */
async function withFetch(routes: { s2: () => Response; openalex: (url: URL) => Response }, run: () => Promise<void>) {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return Promise.resolve(url.hostname.includes("openalex") ? routes.openalex(url) : routes.s2());
  });
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

void test("paper usage points follow the documented layout", () => {
  const points = capture();
  try {
    recordPaperUsage({ tool: "paper_lookup", engine: "openalex-api", fallback: true, outcome: "ok", resultCount: 1, referenceCount: 40, citationCount: 100, durationMs: 1_234 });
  } finally {
    setUsageWriter(undefined);
  }
  assert.deepEqual(points, [{
    indexes: ["paper_lookup"],
    blobs: ["paper_lookup", "9.9.9", "openalex-api", "yes", "ok"],
    doubles: [1, 1.234, 40, 100],
  }]);
});

void test("paper_search records OpenAlex answering after Semantic Scholar is rate limited, without the query", async () => {
  const points = capture();
  try {
    await withFetch({
      s2: () => Response.json({ message: "Too Many Requests" }, { status: 429 }),
      openalex: () => Response.json({ meta: { count: 1 }, results: [WORK] }),
    }, async () => {
      await handlers().get("paper_search")!({ query: "secret research topic", limit: 10, offset: 0 }, ctx);
    });
  } finally {
    setUsageWriter(undefined);
  }
  assert.equal(points.length, 1);
  assert.deepEqual(points[0]!.indexes, ["paper_search"]);
  assert.deepEqual(points[0]!.blobs, ["paper_search", "9.9.9", "openalex-api", "yes", "ok"]);
  assert.deepEqual([points[0]!.doubles![0], points[0]!.doubles![2], points[0]!.doubles![3]], [1, 0, 0]);
  assert.ok(!JSON.stringify(points).includes("secret"));
});

void test("paper_lookup records the error code and engine when no fallback applies", async () => {
  const points = capture();
  try {
    await withFetch({
      s2: () => Response.json({ error: "Paper not found" }, { status: 404 }),
      openalex: () => { throw new Error("OpenAlex must not be called"); },
    }, async () => {
      await handlers().get("paper_lookup")!({ paperId: "649def34f8be52c8b66281af98ae884c09aef38b" }, ctx);
    });
  } finally {
    setUsageWriter(undefined);
  }
  assert.equal(points.length, 1);
  assert.deepEqual(points[0]!.blobs, ["paper_lookup", "9.9.9", "semantic-scholar-api", "no", "INVALID_INPUT"]);
  assert.equal(points[0]!.doubles![0], 0);
  assert.ok(!JSON.stringify(points).includes("649def"));
});

void test("paper_lookup of an OpenAlex work id goes to OpenAlex without counting as a fallback", async () => {
  const points = capture();
  try {
    await withFetch({
      s2: () => { throw new Error("Semantic Scholar must not be called"); },
      openalex: (url) => url.pathname.endsWith("/W1")
        ? Response.json({ ...WORK, referenced_works: ["https://openalex.org/W2"] })
        : Response.json({ results: url.searchParams.get("filter")?.startsWith("openalex_id") ? [{ id: "https://openalex.org/W2", display_name: "Ref" }] : [] }),
    }, async () => {
      await handlers().get("paper_lookup")!({ paperId: "W1" }, ctx);
    });
  } finally {
    setUsageWriter(undefined);
  }
  assert.deepEqual(points[0]!.blobs, ["paper_lookup", "9.9.9", "openalex-api", "no", "ok"]);
  assert.deepEqual([points[0]!.doubles![0], points[0]!.doubles![2], points[0]!.doubles![3]], [1, 1, 0]);
});

void test("lite services write usage points to the USAGE_LOG binding", () => {
  const points: Point[] = [];
  const usageLog = { writeDataPoint: (point?: Point) => { points.push(point ?? {}); } };
  createLiteGroundlaneServices(parseConfig({ GROUNDLANE_AUTH_TOKEN: "test-token-that-is-long-enough-for-tests" }), { d1: {} as never, r2: {} as never, usageLog });
  try {
    recordPaperUsage({ tool: "paper_search", engine: "semantic-scholar-api", fallback: false, outcome: "ok", resultCount: 3, referenceCount: 0, citationCount: 0, durationMs: 10 });
  } finally {
    setUsageWriter(undefined);
  }
  assert.deepEqual(points[0]!.blobs, ["paper_search", MCP_SERVER_INFO.version, "semantic-scholar-api", "no", "ok"]);

  createLiteGroundlaneServices(parseConfig({ GROUNDLANE_AUTH_TOKEN: "test-token-that-is-long-enough-for-tests" }), { d1: {} as never, r2: {} as never });
  recordPaperUsage({ tool: "paper_search", engine: "", fallback: false, outcome: "ok", resultCount: 0, referenceCount: 0, citationCount: 0, durationMs: 0 });
  assert.equal(points.length, 1);
});
