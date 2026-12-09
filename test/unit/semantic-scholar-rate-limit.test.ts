import assert from "node:assert/strict";
import test from "node:test";

import { RequestPacer, SemanticScholarProvider } from "../../src/adapters/research/semantic-scholar.js";
import { GroundlaneError } from "../../src/core/errors.js";

/** Virtual clock: sleep advances time instantly, so tests are deterministic and fast. */
function harness(responses: Array<() => Response>, apiKey?: string, advanceClock = true) {
  let now = 1_000_000;
  const calls: Array<{ at: number; headers: Record<string, string> }> = [];
  const sleeps: number[] = [];
  const provider = new SemanticScholarProvider({
    ...(apiKey === undefined ? {} : { apiKey }),
    timeoutMs: 15_000,
    pacer: new RequestPacer(),
    now: () => now,
    sleep: (ms) => { if (ms > 0) sleeps.push(ms); if (advanceClock) now += ms; return Promise.resolve(); },
    fetch: (_input, init) => {
      calls.push({ at: now, headers: init?.headers as Record<string, string> });
      const next = responses.shift();
      assert.ok(next, "unexpected extra request");
      return Promise.resolve(next());
    },
  });
  return { provider, calls, sleeps, signal: new AbortController().signal };
}

const ok = () => Response.json({ total: 1, data: [{ paperId: "p1", title: "T" }] });
const limited = (retryAfter?: string) => () =>
  new Response("slow down", { status: 429, ...(retryAfter === undefined ? {} : { headers: { "retry-after": retryAfter } }) });

void test("keyed calls are spaced at least one second apart", async () => {
  // The clock stands still while the calls are scheduled, as when they arrive together.
  const { provider, calls, sleeps, signal } = harness([ok, ok, ok], "key", false);
  // Three simultaneous calls: the first starts now, the others are scheduled one interval apart.
  await Promise.all([provider.search("a", signal), provider.search("b", signal), provider.search("c", signal)]);
  assert.deepEqual(sleeps, [1_100, 2_200]);
  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.headers["x-api-key"], "key");
});

void test("RequestPacer schedules from the later of now and the next free slot", () => {
  const pacer = new RequestPacer();
  assert.equal(pacer.reserve(0, 1_000), 0);
  assert.equal(pacer.reserve(100, 1_000), 900);
  assert.equal(pacer.reserve(5_000, 1_000), 0);
});

void test("a 429 is retried after Retry-After and then succeeds", async () => {
  const { provider, calls, sleeps, signal } = harness([limited("3"), ok], "key");
  const result = await provider.search("q", signal);
  assert.equal(result.papers[0]!.paperId, "p1");
  assert.equal(calls.length, 2);
  assert.ok(sleeps.includes(3_000), `sleeps ${sleeps.join(",")}`);
});

void test("repeated 429s give up after the retry limit with RATE_LIMITED", async () => {
  const { provider, calls, signal } = harness([limited(), limited(), limited()]);
  await assert.rejects(provider.search("q", signal), (error) =>
    error instanceof GroundlaneError && error.code === "RATE_LIMITED" && /no API key/u.test(error.message));
  assert.equal(calls.length, 3);
});

void test("a Retry-After beyond the time budget fails fast instead of waiting", async () => {
  const { provider, calls, sleeps, signal } = harness([limited("60")], "key");
  await assert.rejects(provider.getPaper("p1", signal), (error) =>
    error instanceof GroundlaneError && error.code === "RATE_LIMITED");
  assert.equal(calls.length, 1);
  assert.ok(!sleeps.some((ms) => ms >= 10_000), `sleeps ${sleeps.join(",")}`);
});

void test("non-429 errors are not retried", async () => {
  const { provider, calls, signal } = harness([() => new Response("nope", { status: 500 })]);
  await assert.rejects(provider.search("q", signal), (error) =>
    error instanceof GroundlaneError && error.code === "UPSTREAM_ERROR");
  assert.equal(calls.length, 1);
});

void test("numeric external ids are returned as strings, matching the tool output schema", async () => {
  const body = { paperId: "p1", title: "T", externalIds: { ArXiv: "2005.11401", CorpusId: 218869575, DBLP: null } };
  const { provider, signal } = harness([() => Response.json(body)], "key");
  const paper = await provider.getPaper("arXiv:2005.11401", signal);
  assert.deepEqual(paper.externalIds, { ArXiv: "2005.11401", CorpusId: "218869575" });
});
