import assert from "node:assert/strict";
import test from "node:test";
import { parseConfig, parseSearchMonthlyRequestBudgets } from "../src/config.js";

const token = "x".repeat(32);

void test("durable document output storage is opt-in and validates its path", () => {
  assert.equal(parseConfig({ GROUNDLANE_AUTH_TOKEN: token }).documentArtifactStatePath, undefined);
  assert.equal(parseConfig({ GROUNDLANE_AUTH_TOKEN: token, DOCUMENT_ARTIFACT_STATE_PATH: "/tmp/output.sqlite" }).documentArtifactStatePath, "/tmp/output.sqlite");
});

void test("edge document output is opt-in and requires internal signing", () => {
  assert.equal(parseConfig({ GROUNDLANE_AUTH_TOKEN: token }).documentOutputEdgeEnabled, false);
  assert.throws(() => parseConfig({ GROUNDLANE_AUTH_TOKEN: token, DOCUMENT_OUTPUT_EDGE_ENABLED: "true" }), /SIGNING_SECRET/u);
  assert.equal(parseConfig({ GROUNDLANE_AUTH_TOKEN: token, DOCUMENT_OUTPUT_EDGE_ENABLED: "true", GROUNDLANE_INTERNAL_SIGNING_SECRET: "dedicated-output-signing-secret-32" }).documentOutputEdgeEnabled, true);
});

void test("parseConfig applies bounded defaults and deduplicates provider order", () => {
  const config = parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    SEARCH_PROVIDER_ORDER: "exa,linkup,keenable,tinyfish,searchapi,serper,you,tavily,exa,unknown",
    EXA_API_KEY: "exa-key",
    LINKUP_API_KEY: "linkup-key",
    KEENABLE_API_KEY: "keenable-key",
    TINYFISH_API_KEY: "tinyfish-key",
    SEARCHAPI_API_KEY: "searchapi-key",
    SERPER_API_KEY: "serper-key",
    YOU_API_KEY: "you-key",
  });

  assert.equal(config.port, 8080);
  assert.deepEqual(config.searchProviderOrder, [
    "exa",
    "linkup",
    "keenable",
    "tinyfish",
    "searchapi",
    "serper",
    "you",
    "tavily",
  ]);
  assert.deepEqual(config.providerKeys, {
    exa: "exa-key",
    linkup: "linkup-key",
    keenable: "keenable-key",
    tinyfish: "tinyfish-key",
    searchapi: "searchapi-key",
    serper: "serper-key",
    you: "you-key",
  });
  assert.equal(config.searchMonthlyRequestBudgets.serpapi, 250);
  assert.equal(config.searchMonthlyRequestBudgets.linkup, 100);
  assert.equal(config.searchMonthlyRequestBudgets.searchapi, 0);
  assert.equal(config.searchMonthlyRequestBudgets.tinyfish, 3000);
  assert.equal(config.searchMonthlyRequestBudgets.serper, 0);
  assert.equal(config.searchMonthlyRequestBudgets.you, 3000);
  assert.equal(config.searchDailyRequestBudgets.you, 100);
  assert.equal(config.readerBackend, "disabled");
  assert.equal(config.browserBackend, "disabled");
  assert.equal(config.browserlessRegion, "sfo");
  assert.equal(config.documentCacheStatePath, undefined);
  assert.equal(config.asyncTaskStatePath, undefined);
  assert.equal(config.asyncTaskEdgeEnabled, false);
  assert.equal(config.artifactEdgeEnabled, false);
  assert.equal(config.documentCacheEdgeEnabled, false);
  assert.equal(config.documentCacheDefaultTtlSeconds, 86_400);
  assert.equal(config.documentCacheMaxTtlSeconds, 2_592_000);
  assert.equal(config.documentUploadMaxTtlSeconds, 3_600);
  assert.equal(config.documentArtifactMaxTtlSeconds, 2_592_000);
});

void test("parseConfig accepts bounded operator upload and artifact TTL caps", () => {
  const config = parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    DOCUMENT_UPLOAD_MAX_TTL_SECONDS: "1200",
    DOCUMENT_ARTIFACT_MAX_TTL_SECONDS: "172800",
  });
  assert.equal(config.documentUploadMaxTtlSeconds, 1_200);
  assert.equal(config.documentArtifactMaxTtlSeconds, 172_800);

  assert.throws(() => parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    DOCUMENT_UPLOAD_MAX_TTL_SECONDS: "899",
  }), /DOCUMENT_UPLOAD_MAX_TTL_SECONDS/u);
  assert.throws(() => parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    DOCUMENT_ARTIFACT_MAX_TTL_SECONDS: "2592001",
  }), /DOCUMENT_ARTIFACT_MAX_TTL_SECONDS|less than or equal/u);
});

void test("parseConfig enables only explicit edge storage modes", () => {
  const config = parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    ASYNC_TASK_STATE_PATH: "/var/lib/groundlane/tasks.sqlite",
    ASYNC_TASK_EDGE_ENABLED: "true",
    ARTIFACT_EDGE_ENABLED: "true",
    DOCUMENT_CACHE_EDGE_ENABLED: "true",
    GROUNDLANE_INTERNAL_SIGNING_SECRET: "internal-signing-secret-0123456789",
  });
  assert.equal(config.asyncTaskStatePath, "/var/lib/groundlane/tasks.sqlite");
  assert.equal(config.asyncTaskEdgeEnabled, true);
  assert.equal(config.artifactEdgeEnabled, true);
  assert.equal(config.documentCacheEdgeEnabled, true);
  assert.equal(config.internalSigningSecret, "internal-signing-secret-0123456789");
  assert.throws(() => parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    ASYNC_TASK_EDGE_ENABLED: "yes",
  }), /boolean|expected/i);
  assert.throws(() => parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    ARTIFACT_EDGE_ENABLED: "yes",
  }), /boolean|expected/i);
  assert.throws(() => parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    DOCUMENT_CACHE_EDGE_ENABLED: "true",
  }), /GROUNDLANE_INTERNAL_SIGNING_SECRET/u);
});

void test("parseConfig keeps the Worker's document cache disabled reason only while the cache is off", () => {
  assert.equal(
    parseConfig({ GROUNDLANE_AUTH_TOKEN: token, DOCUMENT_CACHE_DISABLED_REASON: "missing_signing_secret" })
      .documentCacheDisabledReason,
    "missing_signing_secret",
  );
  assert.equal(parseConfig({ GROUNDLANE_AUTH_TOKEN: token, DOCUMENT_CACHE_DISABLED_REASON: "" })
    .documentCacheDisabledReason, undefined);
  assert.equal(parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    DOCUMENT_CACHE_EDGE_ENABLED: "true",
    GROUNDLANE_INTERNAL_SIGNING_SECRET: "internal-signing-secret-0123456789",
    DOCUMENT_CACHE_DISABLED_REASON: "config_disabled",
  }).documentCacheDisabledReason, undefined);
  assert.throws(() => parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    DOCUMENT_CACHE_DISABLED_REASON: "because",
  }), /DOCUMENT_CACHE_DISABLED_REASON|Invalid/u);
});

void test("parseSearchMonthlyRequestBudgets validates provider names and duplicates", () => {
  assert.deepEqual(parseSearchMonthlyRequestBudgets("tavily:10,serpapi:0,searchapi:2,linkup:3,keenable:4,tinyfish:5,serper:2,you:1"), {
    tavily: 10,
    serpapi: 0,
    searchapi: 2,
    linkup: 3,
    keenable: 4,
    tinyfish: 5,
    serper: 2,
    you: 1,
  });
  assert.throws(
    () => parseSearchMonthlyRequestBudgets("unknown:10"),
    /Invalid SEARCH_MONTHLY_REQUEST_BUDGETS/u,
  );
  assert.throws(
    () => parseSearchMonthlyRequestBudgets("tavily:10,tavily:20"),
    /Duplicate SEARCH_MONTHLY_REQUEST_BUDGETS/u,
  );
});

void test("parseConfig rejects short authentication tokens", () => {
  assert.throws(
    () => parseConfig({ GROUNDLANE_AUTH_TOKEN: "short" }),
    /Too small|greater than or equal to 32/u,
  );
});

void test("parseConfig rejects an empty provider order", () => {
  assert.throws(
    () =>
      parseConfig({
        GROUNDLANE_AUTH_TOKEN: token,
        SEARCH_PROVIDER_ORDER: "unknown",
      }),
    /SEARCH_PROVIDER_ORDER/u,
  );
});

void test("parseConfig treats blank optional provider keys as unset", () => {
  const config = parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    TAVILY_API_KEY: "",
    EXA_API_KEY: "   ",
    BRAVE_API_KEY: "",
    FIRECRAWL_API_KEY: "",
    SERPAPI_API_KEY: "",
    SEARCHAPI_API_KEY: "",
    BROWSERBASE_API_KEY: "",
    PARALLEL_API_KEY: "",
    LINKUP_API_KEY: "",
    KEENABLE_API_KEY: "",
    TINYFISH_API_KEY: "",
    SERPER_API_KEY: "",
    YOU_API_KEY: "",
    BROWSERLESS_TOKEN: "",
  });

  assert.deepEqual(config.providerKeys, {});
});

void test("parseConfig treats blank document cache state path as unset", () => {
  assert.equal(parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    DOCUMENT_CACHE_STATE_PATH: "   ",
  }).documentCacheStatePath, undefined);
});

void test("parseConfig retains an explicit document cache state path", () => {
  const config = parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    DOCUMENT_CACHE_STATE_PATH: "/var/lib/groundlane/document-cache.sqlite",
    DOCUMENT_CACHE_DEFAULT_TTL_SECONDS: "600",
    DOCUMENT_CACHE_MAX_TTL_SECONDS: "3600",
  });
  assert.equal(config.documentCacheStatePath, "/var/lib/groundlane/document-cache.sqlite");
  assert.equal(config.documentCacheDefaultTtlSeconds, 600);
  assert.equal(config.documentCacheMaxTtlSeconds, 3_600);
});

void test("parseConfig rejects cache defaults above the operator maximum", () => {
  assert.throws(() => parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    DOCUMENT_CACHE_DEFAULT_TTL_SECONDS: "3600",
    DOCUMENT_CACHE_MAX_TTL_SECONDS: "600",
  }), /must not exceed/u);
});

void test("parseConfig requires a Browserless token for the remote browser backend", () => {
  assert.throws(
    () =>
      parseConfig({
        GROUNDLANE_AUTH_TOKEN: token,
        BROWSER_BACKEND: "browserless",
      }),
    /BROWSERLESS_TOKEN/u,
  );
  const config = parseConfig({
    GROUNDLANE_AUTH_TOKEN: token,
    READER_BACKEND: "jina",
    BROWSER_BACKEND: "browserless",
    BROWSERLESS_TOKEN: "browserless-token",
    BROWSERLESS_REGION: "lon",
  });
  assert.equal(config.readerBackend, "jina");
  assert.equal(config.browserBackend, "browserless");
  assert.equal(config.browserlessToken, "browserless-token");
  assert.equal(config.browserlessRegion, "lon");
});
