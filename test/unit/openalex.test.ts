import assert from "node:assert/strict";
import test from "node:test";

import {
  abstractFromInvertedIndex,
  normalizeWork,
  OpenAlexProvider,
  openAlexWorkPath,
} from "../../src/adapters/research/openalex.js";
import type { PaperMetadata, PaperSearchResult } from "../../src/adapters/research/semantic-scholar.js";
import { GroundlaneError } from "../../src/core/errors.js";
import { FallbackPaperProvider } from "../../src/tools/paper-search.js";

const signal = new AbortController().signal;

/** Trimmed from a real /works response. */
const WORK = {
  id: "https://openalex.org/W3027879771",
  display_name: "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks",
  publication_year: 2020,
  cited_by_count: 5000,
  ids: {
    openalex: "https://openalex.org/W3027879771",
    doi: "https://doi.org/10.48550/arxiv.2005.11401",
    mag: "3027879771",
    arxiv: "https://arxiv.org/abs/2005.11401",
  },
  primary_location: { source: { display_name: "arXiv (Cornell University)" } },
  best_oa_location: { pdf_url: "https://arxiv.org/pdf/2005.11401" },
  authorships: [{ author: { id: "https://openalex.org/A1", display_name: "Patrick Lewis" } }, { author: {} }],
  abstract_inverted_index: { "Large": [0], "models": [2], "language": [1] },
  topics: [
    { field: { display_name: "Computer Science" } },
    { field: { display_name: "Computer Science" } },
    { field: { display_name: "Mathematics" } },
  ],
};

void test("an OpenAlex work maps to the paper schema", () => {
  const paper = normalizeWork(WORK);
  assert.equal(paper.paperId, "W3027879771");
  assert.equal(paper.abstract, "Large language models");
  assert.equal(paper.venue, "arXiv (Cornell University)");
  assert.deepEqual(paper.authors, [{ name: "Patrick Lewis", authorId: "A1" }]);
  assert.deepEqual(paper.externalIds, {
    OpenAlex: "W3027879771", DOI: "10.48550/arxiv.2005.11401", ArXiv: "2005.11401", MAG: "3027879771",
  });
  assert.deepEqual(paper.fieldsOfStudy, ["Computer Science", "Mathematics"]);
  assert.equal(paper.url, "https://openalex.org/W3027879771");
  assert.equal(paper.openAccessPdf, "https://arxiv.org/pdf/2005.11401");
  assert.equal(paper.references, null);
  assert.equal(abstractFromInvertedIndex(null), null);
});

void test("lookup ids map to OpenAlex work paths", () => {
  assert.equal(openAlexWorkPath("w123"), "/works/W123");
  assert.equal(openAlexWorkPath("https://openalex.org/W123"), "/works/W123");
  assert.equal(openAlexWorkPath("arXiv:2005.11401v2"), "/works/doi:10.48550/arXiv.2005.11401");
  assert.equal(openAlexWorkPath("10.1145/3292500.3330701"), "/works/doi:10.1145/3292500.3330701");
  assert.equal(openAlexWorkPath("DOI:10.1000/x y"), undefined);
  assert.equal(openAlexWorkPath("649def34f8be52c8b66281af98ae884c09aef38b"), undefined);
  assert.equal(openAlexWorkPath("CorpusId:218869575"), undefined);
});

function provider(responses: Array<() => Response>, apiKey?: string) {
  const urls: URL[] = [];
  const instance = new OpenAlexProvider({
    ...(apiKey === undefined ? {} : { apiKey }),
    now: () => 0,
    sleep: () => Promise.resolve(),
    fetch: (input) => {
      urls.push(new URL(input instanceof Request ? input.url : String(input)));
      const next = responses.shift();
      assert.ok(next, "unexpected extra request");
      return Promise.resolve(next());
    },
  });
  return { instance, urls };
}

const page = (ids: number[]) => () => Response.json({
  meta: { count: 500 },
  results: ids.map((id) => ({ ...WORK, id: `https://openalex.org/W${id}` })),
});

void test("search sends the key and uses one call for a page-aligned offset", async () => {
  const { instance, urls } = provider([page([21, 22, 23, 24, 25, 26, 27, 28, 29, 30])], "k");
  const result = await instance.search("rag", signal, 10, 20);
  assert.equal(urls.length, 1);
  assert.equal(urls[0]!.searchParams.get("page"), "3");
  assert.equal(urls[0]!.searchParams.get("per_page"), "10");
  assert.equal(urls[0]!.searchParams.get("api_key"), "k");
  assert.equal(result.total, 500);
  assert.equal(result.papers[0]!.paperId, "W21");
});

void test("search covers an unaligned offset across two 100-result pages", async () => {
  const first = Array.from({ length: 100 }, (_, i) => i);
  const second = Array.from({ length: 100 }, (_, i) => 100 + i);
  const { instance, urls } = provider([page(first), page(second)]);
  const result = await instance.search("rag", signal, 10, 95);
  assert.deepEqual(urls.map((url) => url.searchParams.get("page")), ["1", "2"]);
  assert.equal(urls[0]!.searchParams.has("api_key"), false);
  assert.deepEqual(result.papers.map((paper) => paper.paperId), ["W95", "W96", "W97", "W98", "W99", "W100", "W101", "W102", "W103", "W104"]);
});

void test("an unactivated key falls back to keyless; a spent daily budget is not retried", async () => {
  const { instance, urls } = provider([
    () => new Response("{}", { status: 403 }),
    () => Response.json(WORK),
    () => Response.json({ results: [] }),
  ], "pending");
  assert.equal((await instance.getPaper("W3027879771", signal)).paperId, "W3027879771");
  assert.equal(urls[1]!.searchParams.has("api_key"), false);

  const budget = provider([() => Response.json({ reason: "daily_budget" }, { status: 429, headers: { "retry-after": "1" } })]);
  await assert.rejects(budget.instance.search("rag", signal), (error) =>
    error instanceof GroundlaneError && error.code === "RATE_LIMITED" && /daily budget/u.test(error.message));
  assert.equal(budget.urls.length, 1);
});

void test("a per-second 429 is retried once after Retry-After", async () => {
  const { instance, urls } = provider([
    () => Response.json({ reason: "requests_per_second" }, { status: 429, headers: { "retry-after": "1" } }),
    page([1]),
  ]);
  assert.equal((await instance.search("rag", signal)).papers.length, 1);
  assert.equal(urls.length, 2);
});

function stub(name: string, outcome: "ok" | GroundlaneError) {
  const calls: string[] = [];
  const paper = { ...normalizeWork(WORK), paperId: name };
  const run = <T>(value: T): Promise<T> => {
    calls.push(name);
    return outcome === "ok" ? Promise.resolve(value) : Promise.reject(outcome);
  };
  return {
    calls,
    search: (): Promise<PaperSearchResult> => run({ papers: [paper], total: 1, engine: name }),
    getPaper: (): Promise<PaperMetadata> => run(paper),
  };
}

const rateLimited = new GroundlaneError("RATE_LIMITED", "paper-search", "slow down", true);
const notFound = new GroundlaneError("INVALID_INPUT", "paper-search", "Paper not found", false);

void test("fallback answers when the primary is rate limited, not when the input is invalid", async () => {
  const limited = new FallbackPaperProvider(stub("s2", rateLimited), stub("openalex", "ok"));
  assert.equal((await limited.search("q", signal, 10, 0)).engine, "openalex");
  assert.equal((await limited.getPaper("arXiv:2005.11401", signal)).paperId, "openalex");
  await assert.rejects(limited.getPaper("649def34f8be52c8b66281af98ae884c09aef38b", signal), rateLimited);

  const missing = new FallbackPaperProvider(stub("s2", notFound), stub("openalex", "ok"));
  await assert.rejects(missing.search("q", signal, 10, 0), notFound);
});

void test("OpenAlex work ids go straight to OpenAlex", async () => {
  const primary = stub("s2", "ok");
  const fallback = new FallbackPaperProvider(primary, stub("openalex", "ok"));
  assert.equal((await fallback.getPaper("W3027879771", signal)).paperId, "openalex");
  assert.deepEqual(primary.calls, []);
});

void test("lookup lists references in the work's order and most-cited citations", async () => {
  const { instance, urls } = provider([
    () => Response.json({ ...WORK, referenced_works: ["https://openalex.org/W2", "https://openalex.org/W1", "junk"] }),
    () => Response.json({ results: [{ id: "https://openalex.org/W1", display_name: "One" }, { id: "https://openalex.org/W2", display_name: "Two" }] }),
    () => Response.json({ results: [{ id: "https://openalex.org/W9", display_name: "Citer" }, { id: "https://openalex.org/W8" }] }),
  ]);
  const paper = await instance.getPaper("arXiv:2005.11401", signal);
  assert.deepEqual(paper.references, [{ paperId: "W2", title: "Two" }, { paperId: "W1", title: "One" }]);
  assert.deepEqual(paper.citations, [{ paperId: "W9", title: "Citer" }]);
  const filters = urls.slice(1).map((url) => url.searchParams.get("filter")).sort();
  assert.deepEqual(filters, ["cites:W3027879771", "openalex_id:W2|W1"]);
});

void test("a failed citation list leaves citations null without failing the lookup", async () => {
  const { instance } = provider([
    () => Response.json(WORK),
    () => new Response("boom", { status: 500 }),
  ]);
  const paper = await instance.getPaper("W3027879771", signal);
  assert.equal(paper.title, WORK.display_name);
  assert.deepEqual(paper.references, []);
  assert.equal(paper.citations, null);
});
