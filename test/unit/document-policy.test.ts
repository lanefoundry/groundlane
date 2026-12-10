import assert from "node:assert/strict";
import test from "node:test";

import {
  createArtifactRetentionPolicy,
  DEFAULT_ARTIFACT_RETENTION_POLICY,
} from "../../src/core/artifact-retention-policy.js";
import { getDocumentPolicyView } from "../../src/core/document-policy.js";
import { ConcurrencyLimiter } from "../../src/core/limits.js";
import { createMcpRegistry } from "../../src/mcp/registry.js";
import { createDocumentPolicyModule, type DocumentPolicyModuleOptions } from "../../src/tools/document-policy.js";

type PolicyHandler = (input: Record<string, unknown>, ctx: { mcpReq: { signal?: AbortSignal } }) => Promise<unknown>;

/** Calls document_policy with `runtime` and returns its runtime section, checked against the output schema. */
async function policyRuntime(runtime: DocumentPolicyModuleOptions["runtime"]): Promise<Record<string, unknown>> {
  let handler: PolicyHandler | undefined;
  let outputSchema: { parse(value: unknown): unknown } | undefined;
  const server = {
    registerTool(name: string, definition: { outputSchema: { parse(value: unknown): unknown } }, registered: PolicyHandler) {
      if (name !== "document_policy") return;
      handler = registered;
      outputSchema = definition.outputSchema;
    },
  };
  await createMcpRegistry([
    createDocumentPolicyModule({
      limiter: new ConcurrencyLimiter(1, 1),
      requestTimeoutMs: 5_000,
      ...(runtime === undefined ? {} : { runtime }),
    }),
  ]).registerAll(server as never);
  assert.ok(handler && outputSchema);
  const content = (await handler({}, { mcpReq: {} }) as { structuredContent: unknown }).structuredContent;
  outputSchema.parse(content);
  return (content as { data: { runtime: Record<string, unknown> } }).data.runtime;
}

void test("document_policy says why the cache is off and omits the reason while it is on", async () => {
  const off = await policyRuntime({ cacheEnabled: false, cacheDisabledReason: "missing_signing_secret" });
  assert.equal(off.cacheEnabled, false);
  assert.equal(off.cacheDisabledReason, "missing_signing_secret");

  const unspecified = await policyRuntime(undefined);
  assert.equal(unspecified.cacheDisabledReason, "config_disabled");

  const on = await policyRuntime({ cacheEnabled: true, cacheDisabledReason: "missing_bindings" });
  assert.equal(on.cacheEnabled, true);
  assert.equal("cacheDisabledReason" in on, false);
});

void test("document policy uses the canonical upload and artifact retention defaults", () => {
  const nowMs = Date.parse("2026-09-05T00:00:00Z");
  const view = getDocumentPolicyView(nowMs);
  assert.deepEqual(
    {
      defaultTtlSeconds: view.upload.defaultTtlSeconds,
      minTtlSeconds: view.upload.minTtlSeconds,
      maxTtlSeconds: view.upload.maxTtlSeconds,
    },
    DEFAULT_ARTIFACT_RETENTION_POLICY.upload,
  );
  assert.deepEqual(
    {
      defaultTtlSeconds: view.artifact.defaultTtlSeconds,
      minTtlSeconds: view.artifact.minTtlSeconds,
      maxTtlSeconds: view.artifact.maxTtlSeconds,
    },
    DEFAULT_ARTIFACT_RETENTION_POLICY.artifact,
  );
});

void test("operator caps are advertised exactly and requests above them are rejected", () => {
  const nowMs = Date.parse("2026-09-05T00:00:00Z");
  const policy = createArtifactRetentionPolicy({
    uploadMaxTtlSeconds: 1_200,
    artifactMaxTtlSeconds: 172_800,
  });
  const bounds = { upload: policy.upload, artifact: policy.artifact };
  const view = getDocumentPolicyView(nowMs, undefined, bounds);
  assert.equal(view.upload.maxTtlSeconds, 1_200);
  assert.equal(view.artifact.maxTtlSeconds, 172_800);
  assert.throws(
    () => getDocumentPolicyView(nowMs, { artifact: { relativeTtlSeconds: 172_801 } }, bounds),
    /exceeds maximum 172800s/u,
  );
});
