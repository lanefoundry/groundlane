import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "../../src/config.js";
import { GroundlaneError } from "../../src/core/errors.js";
import { setUsageWriter } from "../../src/core/usage-log.js";
import { createLiteGroundlaneServices, type LiteEnvBindings } from "../../src/lite-composition.js";
import { getErrorLogSink, setErrorLogSink, toolError } from "../../src/tools/common.js";

type Point = { blobs?: readonly string[]; doubles?: readonly number[]; indexes?: readonly string[] };

const config = () => parseConfig({ GROUNDLANE_AUTH_TOKEN: "test-token-that-is-long-enough-for-tests" });

function createLite(extra: Partial<LiteEnvBindings> = {}) {
  createLiteGroundlaneServices(config(), { d1: {} as never, r2: {} as never, ...extra });
}

function reset() {
  setErrorLogSink(undefined);
  setUsageWriter(undefined);
}

void test("lite services write tool errors to the ERROR_LOG binding in the container row layout", () => {
  const points: Point[] = [];
  createLite({ errorLog: { writeDataPoint: (point?: Point) => { points.push(point ?? {}); } } });
  try {
    toolError(
      new GroundlaneError("RATE_LIMITED", "search", "x".repeat(400), true, undefined, { code: "retry_later", text: "Retry later" }),
      { tool: "web_search", latencyMs: 42 },
    );
  } finally {
    reset();
  }
  assert.equal(points.length, 1);
  const blobs = points[0]!.blobs!;
  assert.deepEqual(blobs.slice(0, 4), ["web_search", "RATE_LIMITED", "search", "retry_later"]);
  assert.equal(blobs[4]!.length, 256, "message stays bounded to 256 chars");
  assert.equal(blobs[5], "1");
  assert.equal(blobs.length, 8);
  assert.deepEqual(points[0]!.doubles, [42]);
  assert.match(points[0]!.indexes![0]!, /^\d{4}-\d{2}-\d{2}T/);
});

void test("lite error rows never carry raw messages from non-Groundlane errors", () => {
  const points: Point[] = [];
  createLite({ errorLog: { writeDataPoint: (point?: Point) => { points.push(point ?? {}); } } });
  try {
    toolError(new Error("fetch https://secret.example/?token=abc failed"), { tool: "web_fetch", latencyMs: 1 });
  } finally {
    reset();
  }
  assert.equal(points.length, 1);
  assert.ok(!JSON.stringify(points).includes("secret"));
  assert.equal(points[0]!.blobs![4], "The upstream operation failed");
});

void test("a failing ERROR_LOG binding does not change the tool result", () => {
  createLite({ errorLog: { writeDataPoint: () => { throw new Error("binding down"); } } });
  try {
    const result = toolError(new GroundlaneError("UPSTREAM_ERROR", "connect", "boom"), { tool: "web_fetch" }) as {
      structuredContent?: { ok: boolean; error?: { code: string } };
    };
    assert.equal(result.structuredContent?.ok, false);
    assert.equal(result.structuredContent?.error?.code, "UPSTREAM_ERROR");
  } finally {
    reset();
  }
});

void test("lite services without ERROR_LOG leave no error sink installed", () => {
  setErrorLogSink({ record: () => { throw new Error("stale sink must be cleared"); } });
  createLite();
  try {
    assert.equal(getErrorLogSink(), undefined);
    toolError(new GroundlaneError("UPSTREAM_ERROR", "connect", "boom"), { tool: "web_fetch" });
  } finally {
    reset();
  }
});
