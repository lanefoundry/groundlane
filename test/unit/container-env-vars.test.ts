import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { parseConfig } from "../../src/config.js";
import { DEFAULT_SEARCH_PROVIDER_BUDGETS_VALUE, DEFAULT_SEARCH_PROVIDER_ORDER_VALUE } from "../../src/core/search-provider-catalog.js";

/**
 * Settings the Cloudflare container deliberately does not receive: local
 * filesystem state paths and corpus storage that only self-hosted deployments use.
 */
const SELF_HOST_ONLY = new Set([
  "ASYNC_TASK_STATE_PATH",
  "CORPUS_MAX_SOURCE_BYTES",
  "CORPUS_STATE_PATH",
  "CORPUS_TENANT_ID",
  "DOCUMENT_ARTIFACT_STATE_PATH",
  "DOCUMENT_CACHE_STATE_PATH",
]);

/** Evaluates the real GroundlaneContainer class and returns the envVars it builds for `env`. */
async function containerEnvVars(env: Record<string, unknown>): Promise<Record<string, string>> {
  const source = await readFile(new URL("../../src/worker/index.ts", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("index.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const container = parsed.statements.find((statement): statement is ts.ClassDeclaration =>
    ts.isClassDeclaration(statement) && statement.name?.text === "GroundlaneContainer");
  assert.ok(container);
  const declaration = ts.factory.updateClassDeclaration(container,
    container.modifiers?.filter((modifier) => modifier.kind !== ts.SyntaxKind.ExportKeyword),
    container.name, container.typeParameters, container.heritageClauses, container.members);
  const emitted = ts.transpileModule(
    `${ts.createPrinter().printNode(ts.EmitHint.Unspecified, declaration, parsed)}\nresult = new GroundlaneContainer({}, env).envVars;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, useDefineForClassFields: true } },
  ).outputText;
  class Container {
    env: Record<string, unknown>;
    constructor(_ctx: unknown, workerEnv: Record<string, unknown>) { this.env = workerEnv; }
    static set outboundByHost(_handlers: unknown) { /* registration is covered elsewhere */ }
  }
  const sandbox: Record<string, unknown> = {
    Container,
    env,
    result: undefined,
    DEFAULT_SEARCH_PROVIDER_ORDER_VALUE,
    DEFAULT_SEARCH_PROVIDER_BUDGETS_VALUE,
    DOCUMENT_CACHE_BRIDGE_HOST: "groundlane-cache.internal",
    DOCUMENT_OUTPUT_HOST: "groundlane-output.internal",
    TELEMETRY_BRIDGE_HOST: "groundlane-telemetry.internal",
    handleDocumentCacheOutbound: () => undefined,
    handleDocumentOutputOutbound: () => undefined,
    handleTelemetryOutbound: () => undefined,
  };
  runInNewContext(emitted, sandbox, { timeout: 1_000 });
  return sandbox.result as Record<string, string>;
}

void test("container env built from a minimal Worker env parses as a valid config", async () => {
  // Only the required secret: every optional setting is unset, as in a fresh deployment.
  const envVars = await containerEnvVars({ GROUNDLANE_AUTH_TOKEN: "t".repeat(32) });
  assert.doesNotThrow(() => parseConfig(envVars));
});

void test("container env passes every config setting except self-host-only ones", async () => {
  const configSource = await readFile(new URL("../../src/config.ts", import.meta.url), "utf8");
  const schema = /z\.object\(\{(.*?)\n\}\)/su.exec(configSource);
  assert.ok(schema, "environment schema not found in src/config.ts");
  const configKeys = [...schema[1]!.matchAll(/^\s+([A-Z][A-Z0-9_]+):/gmu)].map((match) => match[1]!);
  assert.ok(configKeys.length > 40);

  // Give every key a value so conditional entries are included too.
  const everything = Object.fromEntries(configKeys.map((key) => [key, "1"]));
  const envVars = await containerEnvVars({ ...everything, GROUNDLANE_AUTH_TOKEN: "t".repeat(32) });
  const missing = configKeys.filter((key) => !(key in envVars) && !SELF_HOST_ONLY.has(key));
  assert.deepEqual(missing, [], "pass these to the container in src/worker/index.ts, or list them as self-host-only");
});

void test("configured daily budgets and the Semantic Scholar key reach the container", async () => {
  const envVars = await containerEnvVars({
    GROUNDLANE_AUTH_TOKEN: "t".repeat(32),
    SEARCH_DAILY_REQUEST_BUDGETS: "you:100",
    SEMANTIC_SCHOLAR_API_KEY: "s2-key",
  });
  assert.equal(envVars.SEARCH_DAILY_REQUEST_BUDGETS, "you:100");
  assert.equal(envVars.SEMANTIC_SCHOLAR_API_KEY, "s2-key");
});
