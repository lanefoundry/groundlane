import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";

import { createContainerApp } from "../../src/container/app.js";
import { createMcpRegistry } from "../../src/mcp/registry.js";

interface Point { blobs?: readonly string[] }

async function withApp(
  options: Parameters<typeof createContainerApp>[0],
  run: (url: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer(createContainerApp(options));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  try {
    await run(`http://127.0.0.1:${String(address.port)}/mcp`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function post(url: string, headers: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

void test("container records why it rejected a request, without credentials", async () => {
  const points: Point[] = [];
  const secretToken = "static-token-value-that-must-not-leak";
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (line: unknown) => { warnings.push(String(line)); };
  try {
    await withApp({
      authToken: secretToken,
      authMode: "local_static",
      errorLogWriter: { writeDataPoint: (point) => { points.push(point); } },
      registryFactory: () => createMcpRegistry([]),
    }, async (url) => {
      assert.equal((await post(url, {})).status, 401);
      assert.equal((await post(url, { authorization: "Bearer wrong-token" })).status, 401);
    });
  } finally {
    console.warn = originalWarn;
  }
  const rows = points.map((point) => point.blobs ?? []);
  assert.deepEqual(rows.map((blobs) => [blobs[0], blobs[1], blobs[2], blobs[3]]), [
    ["container_auth", "UNAUTHORIZED", "local_static", "missing_bearer"],
    ["container_auth", "UNAUTHORIZED", "local_static", "invalid_bearer"],
  ]);
  const recorded = JSON.stringify([rows, warnings]);
  assert.ok(!recorded.includes(secretToken));
  assert.ok(!recorded.includes("wrong-token"));
  assert.match(warnings[0] ?? "", /"event":"container_auth_rejected"/);
});

void test("a worker_internal_context listener records raw bearers it refuses", async () => {
  const points: Point[] = [];
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    await withApp({
      authToken: "unused",
      authMode: "worker_internal_context",
      internalSigningSecret: "s".repeat(48),
      errorLogWriter: { writeDataPoint: (point) => { points.push(point); } },
      registryFactory: () => createMcpRegistry([]),
    }, async (url) => {
      assert.equal((await post(url, { authorization: "Bearer unused" })).status, 401);
    });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(points[0]?.blobs?.[2], "worker_internal_context");
  assert.equal(points[0]?.blobs?.[3], "missing_context");
});
