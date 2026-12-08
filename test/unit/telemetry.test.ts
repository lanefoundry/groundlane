import assert from "node:assert/strict";
import test from "node:test";
import type { OutboundHandlerContext } from "@cloudflare/containers";

import { BridgeAnalyticsWriter, TELEMETRY_BRIDGE_HOST, TELEMETRY_BRIDGE_PATH } from "../../src/core/telemetry-bridge.js";
import { hostOf, recordWebFetchUsage, setUsageWriter } from "../../src/core/usage-log.js";
import { handleTelemetryOutbound } from "../../src/worker/telemetry-outbound.js";

type Point = { blobs?: readonly string[]; doubles?: readonly number[]; indexes?: readonly string[] };

function recorder() {
  const points: Point[] = [];
  return { points, dataset: { writeDataPoint(point?: Point) { points.push(point ?? {}); } } as unknown as AnalyticsEngineDataset };
}

const containerContext = { className: "GroundlaneContainer", containerId: "abc" } as OutboundHandlerContext;
const url = `http://${TELEMETRY_BRIDGE_HOST}${TELEMETRY_BRIDGE_PATH}`;
const post = (body: unknown, init: RequestInit = {}) =>
  new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...init });

void test("telemetry outbound writes a valid point to the matching dataset", async () => {
  const errors = recorder();
  const usage = recorder();
  const env = { ERROR_LOG: errors.dataset, USAGE_LOG: usage.dataset };
  const response = await handleTelemetryOutbound(post({ dataset: "usage", blobs: ["web_fetch", "example.com"], doubles: [1, 2], indexes: ["web_fetch"] }), env, containerContext);
  assert.equal(response.status, 204);
  assert.deepEqual(usage.points, [{ blobs: ["web_fetch", "example.com"], doubles: [1, 2], indexes: ["web_fetch"] }]);
  assert.equal(errors.points.length, 0);
});

void test("telemetry outbound rejects other callers and malformed or oversized points", async () => {
  const usage = recorder();
  const env = { USAGE_LOG: usage.dataset };
  const other = { className: "SomethingElse", containerId: "abc" } as OutboundHandlerContext;
  assert.equal((await handleTelemetryOutbound(post({ dataset: "usage" }), env, other)).status, 403);
  assert.equal((await handleTelemetryOutbound(new Request(url), env, containerContext)).status, 404);
  assert.equal((await handleTelemetryOutbound(post({ dataset: "billing" }), env, containerContext)).status, 400);
  assert.equal((await handleTelemetryOutbound(post({ dataset: "usage", blobs: Array.from({ length: 21 }, () => "x") }), env, containerContext)).status, 400);
  assert.equal((await handleTelemetryOutbound(post({ dataset: "usage", blobs: ["x".repeat(257)] }), env, containerContext)).status, 400);
  assert.equal((await handleTelemetryOutbound(post({ dataset: "usage", indexes: ["x".repeat(97)] }), env, containerContext)).status, 400);
  assert.equal((await handleTelemetryOutbound(post({ dataset: "usage", extra: 1 }), env, containerContext)).status, 400);
  assert.equal((await handleTelemetryOutbound(new Request(url, { method: "POST", body: "{" }), env, containerContext)).status, 400);
  assert.equal(usage.points.length, 0);
});

void test("telemetry outbound accepts and drops points when the binding is missing", async () => {
  const response = await handleTelemetryOutbound(post({ dataset: "error", blobs: ["x"] }), {}, containerContext);
  assert.equal(response.status, 204);
});

void test("BridgeAnalyticsWriter posts to the telemetry host and swallows failures", async () => {
  const sent: Array<{ url: string; body: unknown }> = [];
  const writer = new BridgeAnalyticsWriter("error", (input, init) => {
    sent.push({ url: input as string, body: JSON.parse(init?.body as string) as unknown });
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  writer.writeDataPoint({ blobs: ["a", "b".repeat(300)], doubles: [3], indexes: ["2026-12-09T00:00:00Z"] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[0]!.url, url);
  assert.deepEqual(sent[0]!.body, { dataset: "error", blobs: ["a", "b".repeat(256)], doubles: [3], indexes: ["2026-12-09T00:00:00Z"] });

  const failing = new BridgeAnalyticsWriter("usage", () => Promise.reject(new Error("offline")));
  assert.doesNotThrow(() => failing.writeDataPoint({ blobs: ["x"] }));
  await new Promise((resolve) => setImmediate(resolve));
});

void test("web_fetch usage events carry the host only, in the documented layout", () => {
  const points: Point[] = [];
  setUsageWriter({ writeDataPoint: (point?: Point) => { points.push(point ?? {}); } }, "9.9.9");
  try {
    recordWebFetchUsage({
      host: hostOf("https://Docs.Example.com/private/path?token=secret#x"),
      contentType: "text/HTML; charset=utf-8",
      engine: "http",
      mode: "continuation",
      cache: "hit",
      truncation: "bytes",
      outcome: "ok",
      rawBytes: 2_000_000,
      totalContentChars: 474_022,
      returnedChars: 14_075,
      durationMs: 1_234,
    });
  } finally {
    setUsageWriter(undefined);
  }
  assert.deepEqual(points, [{
    indexes: ["web_fetch"],
    blobs: ["web_fetch", "9.9.9", "docs.example.com", "text/html", "http", "continuation", "hit", "bytes", "ok"],
    doubles: [2_000_000, 474_022, 14_075, 1.234],
  }]);
  assert.ok(!JSON.stringify(points).includes("private") && !JSON.stringify(points).includes("secret"));
  assert.equal(hostOf("not a url"), "invalid");
});
