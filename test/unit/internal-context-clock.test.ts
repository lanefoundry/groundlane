import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import test from "node:test";

import {
  INTERNAL_CLOCK_SKEW_MS,
  INTERNAL_DEFAULT_TTL_MS,
  mintInternalContext,
  verifyInternalContext,
} from "../../src/worker/internal-context.js";
import { FakeClock } from "../../src/worker/managed-tokens.js";

const signingSecret = "internal-signing-secret-that-is-long-enough";
const subtle = {
  digest: (algorithm: AlgorithmIdentifier, data: BufferSource) => crypto.subtle.digest(algorithm, data),
  timingSafeEqual: (left: ArrayBuffer | ArrayBufferView, right: ArrayBuffer | ArrayBufferView) => {
    const bytes = (value: ArrayBuffer | ArrayBufferView) => value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return timingSafeEqual(bytes(left), bytes(right));
  },
};
const START = 5_000_000;

async function mintAt(ms: number): Promise<string> {
  return mintInternalContext({
    signingSecret,
    audience: "groundlane-mcp-v2",
    method: "POST",
    path: "/mcp",
    requestId: "req-clock",
    principal: { principalId: "owner", authMethod: "static_bearer", scopes: ["mcp"] },
    credentialBinding: "static:legacy",
  }, subtle, new FakeClock(ms));
}

async function verifyAt(token: string, ms: number) {
  return verifyInternalContext(token, {
    signingSecret,
    expectedAudience: "groundlane-mcp-v2",
    expectedMethod: "POST",
    expectedPath: "/mcp",
  }, subtle, new FakeClock(ms));
}

void test("a container clock slightly behind the Worker still accepts a fresh context", async () => {
  const token = await mintAt(START);
  assert.equal((await verifyAt(token, START - 1)).ok, true);
  assert.equal((await verifyAt(token, START - INTERNAL_CLOCK_SKEW_MS)).ok, true);
});

void test("a context from too far in the future is not yet valid", async () => {
  const token = await mintAt(START);
  assert.deepEqual(await verifyAt(token, START - INTERNAL_CLOCK_SKEW_MS - 1), { ok: false, reason: "not_yet_valid" });
});

void test("expiry gets no skew allowance", async () => {
  const token = await mintAt(START);
  assert.equal((await verifyAt(token, START + INTERNAL_DEFAULT_TTL_MS - 1)).ok, true);
  assert.deepEqual(await verifyAt(token, START + INTERNAL_DEFAULT_TTL_MS), { ok: false, reason: "expired" });
});
