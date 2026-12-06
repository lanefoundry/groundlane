import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { z } from "zod";

import { createContainerApp } from "../../src/container/app.js";
import { createMcpRegistry, type McpRequestContext } from "../../src/mcp/registry.js";
import { MCP_MODERN_PROTOCOL_VERSION } from "../../src/mcp/server.js";
import { structuredToolResult } from "../../src/mcp/results.js";
import type { TimingSafeSubtleCrypto } from "../../src/worker/auth.js";
import {
  CONTAINER_INSTANCE_NAME,
  handleWorkerRequest,
  type WorkerEnv,
} from "../../src/worker/handler.js";
import { INTERNAL_CONTEXT_HEADER } from "../../src/worker/internal-context.js";
import {
  BoundedAuditLog,
  createManagedCredential,
  FakeClock,
  FakeManagedTokenStore,
  RotateIdempotencyStore,
} from "../../src/worker/managed-tokens.js";
import { createFakeExecutionContext, createFakeKvNamespace } from "./fakes.js";

const subtle: TimingSafeSubtleCrypto = {
  digest(algorithm, data) {
    return crypto.subtle.digest(algorithm, data);
  },
  timingSafeEqual(left, right) {
    return timingSafeEqual(
      left instanceof ArrayBuffer
        ? new Uint8Array(left)
        : new Uint8Array(left.buffer, left.byteOffset, left.byteLength),
      right instanceof ArrayBuffer
        ? new Uint8Array(right)
        : new Uint8Array(right.buffer, right.byteOffset, right.byteLength),
    );
  },
};

const ctx = createFakeExecutionContext();
const START = Date.parse("2026-02-01T00:00:00.000Z");
const LEGACY = "legacy-token-0123456789abcdef-xyzzy";
const ADMIN = "admin-token-0123456789abcdef-qqqq";
const PASSPHRASE = "owner-passphrase-0123456789abcdef";

type TestEnv = WorkerEnv & {
  GROUNDLANE_ADMIN_TOKEN?: string;
  GROUNDLANE_INTERNAL_SIGNING_SECRET?: string;
  GROUNDLANE_AUTH_MODE?: string;
  __MANAGED_STORE__?: FakeManagedTokenStore | null;
  __MANAGED_CLOCK__?: FakeClock;
  __ADMIN_AUDIT__?: BoundedAuditLog;
  __ADMIN_IDEMPOTENCY__?: RotateIdempotencyStore;
};

function mockEnv(overrides: Partial<TestEnv> = {}): { env: TestEnv; containerCalls: Request[] } {
  const containerCalls: Request[] = [];
  const env: TestEnv = {
    GROUNDLANE_AUTH_TOKEN: LEGACY,
    GROUNDLANE_ADMIN_TOKEN: ADMIN,
    OAUTH_KV: createFakeKvNamespace(),
    OAUTH_OWNER_PASSPHRASE: PASSPHRASE,
    GROUNDLANE_CONTAINER: {
      getByName() {
        return {
          start: () => Promise.resolve(),
          fetch: (request: Request) => {
            containerCalls.push(request);
            return Promise.resolve(Response.json({ ok: true }));
          },
        };
      },
    },
    __MANAGED_STORE__: null,
    __MANAGED_CLOCK__: new FakeClock(START),
    __ADMIN_AUDIT__: new BoundedAuditLog(),
    __ADMIN_IDEMPOTENCY__: new RotateIdempotencyStore(),
    ...overrides,
  };
  return { env, containerCalls };
}

async function setupManaged(): Promise<{ store: FakeManagedTokenStore; clock: FakeClock; rawToken: string; id: string }> {
  const store = new FakeManagedTokenStore();
  const clock = new FakeClock(START);
  let counter = 100;
  const random = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) out[i] = (counter + i) & 255;
    counter += n + 13;
    return out;
  };
  const created = await createManagedCredential(store, subtle, clock, { expiresAt: START + 3_600_000 }, random);
  return { store, clock, rawToken: created.rawToken, id: created.record.id };
}

async function fetchOAuthAccessToken(env: TestEnv): Promise<string> {
  const { buildOAuthProvider } = await import("../../src/worker/oauth.js");
  const provider = buildOAuthProvider(subtle, "https://groundlane.test/mcp");
  const redirectUri = "https://client.example/callback";
  const register = await provider.fetch(
    new Request("https://groundlane.test/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirectUri], application_type: "web", token_endpoint_auth_method: "none" }),
    }),
    env,
    ctx,
  );
  assert.equal(register.status, 201);
  const registerBody: unknown = await register.json();
  const { client_id: clientId } = registerBody as { client_id: string };
  const toB64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
  const verifier = toB64(crypto.getRandomValues(new Uint8Array(32)));
  const challengeBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = toB64(challengeBytes);
  const authUrl = new URL("https://groundlane.test/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  const approve = await provider.fetch(
    new Request(authUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ passphrase: PASSPHRASE }),
    }),
    env,
    ctx,
  );
  assert.equal(approve.status, 302);
  const location = new URL(approve.headers.get("location") as string);
  const code = location.searchParams.get("code") as string;
  const tokenRes = await provider.fetch(
    new Request("https://groundlane.test/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }),
    }),
    env,
    ctx,
  );
  assert.equal(tokenRes.status, 200);
  const tokenBody: unknown = await tokenRes.json();
  const { access_token: accessToken } = tokenBody as { access_token: string };
  return accessToken;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("missing port");
  return address.port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error === undefined ? resolve() : reject(error));
  });
}

// PRD 695/712: admin is rejected on data-plane routes.
void test("712 admin bearer is rejected on mcp readyz oauth register", async () => {
  const { env } = mockEnv();
  for (const path of ["/mcp", "/readyz", "/authorize", "/token", "/register", "/.well-known/oauth-authorization-server"]) {
    const method = path === "/mcp" || path === "/register" || path === "/token" ? "POST" : "GET";
    const response = await handleWorkerRequest(
      new Request(`https://groundlane.test${path}`, {
        method,
        headers: { authorization: `Bearer ${ADMIN}` },
      }),
      env,
      subtle,
      ctx,
    );
    assert.equal(response.status, 403, path);
  }
});

// PRD 695/709: data-plane tokens are 403 on admin, missing is 401.
void test("712 data-plane tokens are forbidden on admin, missing is unauthorized", async () => {
  const managed = await setupManaged();
  const { env } = mockEnv({ __MANAGED_STORE__: managed.store, __MANAGED_CLOCK__: managed.clock });
  const oauth = await fetchOAuthAccessToken(env);
  const cases: Array<{ name: string; headers?: HeadersInit | undefined; expected: number }> = [
    { name: "legacy", headers: { authorization: `Bearer ${LEGACY}` }, expected: 403 },
    { name: "managed", headers: { authorization: `Bearer ${managed.rawToken}` }, expected: 403 },
    { name: "oauth", headers: { authorization: `Bearer ${oauth}` }, expected: 403 },
    { name: "missing", expected: 401 },
  ];
  for (const entry of cases) {
    const response = await handleWorkerRequest(
      new Request(
        "https://groundlane.test/admin/credentials",
        entry.headers === undefined ? {} : { headers: entry.headers },
      ),
      env,
      subtle,
      ctx,
    );
    assert.equal(response.status, entry.expected, entry.name);
  }
});

// PRD 712: legacy matrix.
void test("712 legacy bearer matrix", async () => {
  const { env, containerCalls } = mockEnv();
  const mcp = await handleWorkerRequest(
    new Request("https://groundlane.test/mcp", { method: "POST", headers: { authorization: `Bearer ${LEGACY}` }, body: "{}" }),
    env,
    subtle,
    ctx,
  );
  assert.equal(mcp.status, 200);
  assert.equal(containerCalls.length, 1);
  const readyz = await handleWorkerRequest(
    new Request("https://groundlane.test/readyz", { headers: { authorization: `Bearer ${LEGACY}` } }),
    env,
    subtle,
    ctx,
  );
  assert.equal(readyz.status, 200);
  // /register with legacy reaches OAuth DCR (anti-abuse compat, not admin auth).
  const register = await handleWorkerRequest(
    new Request("https://groundlane.test/register", {
      method: "POST",
      headers: { authorization: `Bearer ${LEGACY}`, "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://client.example/callback"], application_type: "web", token_endpoint_auth_method: "none" }),
    }),
    env,
    subtle,
    ctx,
  );
  assert.equal(register.status, 201);
});

// PRD 712: managed matrix (valid managed reaches data-plane, never admin).
void test("712 managed bearer matrix", async () => {
  const managed = await setupManaged();
  const { env } = mockEnv({ __MANAGED_STORE__: managed.store, __MANAGED_CLOCK__: managed.clock });
  const mcp = await handleWorkerRequest(
    new Request("https://groundlane.test/mcp", { method: "POST", headers: { authorization: `Bearer ${managed.rawToken}` }, body: "{}" }),
    env,
    subtle,
    ctx,
  );
  assert.equal(mcp.status, 200);
  const readyz = await handleWorkerRequest(
    new Request("https://groundlane.test/readyz", { headers: { authorization: `Bearer ${managed.rawToken}` } }),
    env,
    subtle,
    ctx,
  );
  assert.equal(readyz.status, 200);
  // Managed must not unlock DCR register.
  const register = await handleWorkerRequest(
    new Request("https://groundlane.test/register", {
      method: "POST",
      headers: { authorization: `Bearer ${managed.rawToken}`, "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://client.example/callback"], application_type: "web", token_endpoint_auth_method: "none" }),
    }),
    env,
    subtle,
    ctx,
  );
  assert.equal(register.status, 401);
});

// PRD 712: OAuth matrix.
void test("712 oauth bearer matrix", async () => {
  const { env } = mockEnv();
  const oauth = await fetchOAuthAccessToken(env);
  const mcp = await handleWorkerRequest(
    new Request("https://groundlane.test/mcp", { method: "POST", headers: { authorization: `Bearer ${oauth}`, "content-type": "application/json" }, body: "{}" }),
    env,
    subtle,
    ctx,
  );
  assert.equal(mcp.status, 200);
  const readyz = await handleWorkerRequest(
    new Request("https://groundlane.test/readyz", { headers: { authorization: `Bearer ${oauth}` } }),
    env,
    subtle,
    ctx,
  );
  // /readyz is data-plane static/managed only; OAuth is not accepted there.
  assert.equal(readyz.status, 401);
  const register = await handleWorkerRequest(
    new Request("https://groundlane.test/register", {
      method: "POST",
      headers: { authorization: `Bearer ${oauth}`, "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://client.example/callback"], application_type: "web", token_endpoint_auth_method: "none" }),
    }),
    env,
    subtle,
    ctx,
  );
  assert.equal(register.status, 401);
});

// PRD 712: missing credential matrix.
void test("712 missing credential matrix", async () => {
  const { env } = mockEnv();
  assert.equal((await handleWorkerRequest(new Request("https://groundlane.test/mcp", { method: "POST" }), env, subtle, ctx)).status, 401);
  assert.equal((await handleWorkerRequest(new Request("https://groundlane.test/readyz"), env, subtle, ctx)).status, 401);
  assert.equal(
    (
      await handleWorkerRequest(
        new Request("https://groundlane.test/register", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
        env,
        subtle,
        ctx,
      )
    ).status,
    401,
  );
  // OAuth discovery stays public.
  assert.equal((await handleWorkerRequest(new Request("https://groundlane.test/.well-known/oauth-authorization-server"), env, subtle, ctx)).status, 200);
});

// PRD 710: missing admin fails closed, data-plane continues.
void test("710 missing admin token fails closed for admin but data-plane continues", async () => {
  const { env } = mockEnv({ GROUNDLANE_ADMIN_TOKEN: "" });
  const admin = await handleWorkerRequest(new Request("https://groundlane.test/admin/credentials"), env, subtle, ctx);
  assert.equal(admin.status, 503);
  const mcp = await handleWorkerRequest(
    new Request("https://groundlane.test/mcp", { method: "POST", headers: { authorization: `Bearer ${LEGACY}` }, body: "{}" }),
    env,
    subtle,
    ctx,
  );
  assert.equal(mcp.status, 200);
});

// PRD 713: managed-unavailable is explicit, no silent multi-static fallback.
void test("713 managed presented without D1 reports unavailable", async () => {
  const managed = await setupManaged();
  const { env } = mockEnv({ __MANAGED_STORE__: null, __MANAGED_CLOCK__: managed.clock });
  const response = await handleWorkerRequest(
    new Request("https://groundlane.test/mcp", { method: "POST", headers: { authorization: `Bearer ${managed.rawToken}` }, body: "{}" }),
    env,
    subtle,
    ctx,
  );
  assert.equal(response.status, 503);
  const body: unknown = await response.json();
  const { error } = body as { error: { code: string } };
  assert.equal(error.code, "managed_unavailable");
  // Static still works in the same deployment.
  const legacy = await handleWorkerRequest(
    new Request("https://groundlane.test/mcp", { method: "POST", headers: { authorization: `Bearer ${LEGACY}` }, body: "{}" }),
    env,
    subtle,
    ctx,
  );
  assert.equal(legacy.status, 200);
});

// PRD 693: caller override headers cannot escalate to admin or impersonate.
void test("693 caller override headers cannot gain admin or change decision", async () => {
  const { env } = mockEnv();
  const forged = await handleWorkerRequest(
    new Request("https://groundlane.test/admin/credentials", {
      headers: { "x-principal-id": "owner", "x-tenant-id": "t", "x-groundlane-policy": "admin" },
    }),
    env,
    subtle,
    ctx,
  );
  assert.equal(forged.status, 401);
  const mcp = await handleWorkerRequest(
    new Request("https://groundlane.test/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${LEGACY}`, "x-principal-id": "attacker" },
    }),
    env,
    subtle,
    ctx,
  );
  assert.equal(mcp.status, 200);
});

// PRD 707: worker strips caller internal headers before proxying.
void test("707 worker strips caller internal headers before container", async () => {
  const { env, containerCalls } = mockEnv();
  const { INTERNAL_CONTEXT_HEADER } = await import("../../src/worker/internal-context.js");
  await handleWorkerRequest(
    new Request("https://groundlane.test/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${LEGACY}`,
        [INTERNAL_CONTEXT_HEADER]: "forged",
        "x-groundlane-internal-auth": "forged",
        "x-principal-id": "attacker",
      },
      body: "{}",
    }),
    env,
    subtle,
    ctx,
  );
  assert.equal(containerCalls.length, 1);
  const forwarded = containerCalls[0] as Request;
  assert.equal(forwarded.headers.get(INTERNAL_CONTEXT_HEADER), null);
  assert.equal(forwarded.headers.get("x-groundlane-internal-auth"), null);
  assert.equal(forwarded.headers.get("x-principal-id"), null);
});

void test("Worker and Container select signed-context mode from the same signing-secret boundary", async () => {
  const { INTERNAL_CONTEXT_HEADER } = await import("../../src/worker/internal-context.js");
  const { env, containerCalls } = mockEnv({
    GROUNDLANE_INTERNAL_SIGNING_SECRET: "internal-signing-secret-0123456789abcdef",
    // This is deliberately an unrecognized Worker-only injection. Production
    // mode is derived from the signing-secret binding and cannot drift from
    // GroundlaneContainer.envVars.
    GROUNDLANE_AUTH_MODE: "local_static",
  });
  const response = await handleWorkerRequest(
    new Request("https://groundlane.test/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${LEGACY}`,
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "signed-edge", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    env,
    subtle,
    ctx,
  );
  assert.equal(response.status, 200);
  assert.equal(containerCalls.length, 1);
  const forwarded = containerCalls[0] as Request;
  assert.ok((forwarded.headers.get(INTERNAL_CONTEXT_HEADER) ?? "").length > 0);
  assert.equal(forwarded.headers.get("authorization"), null);
  assert.equal(forwarded.headers.get("mcp-protocol-version"), "2026-07-28");
  assert.equal(forwarded.headers.get("mcp-method"), "tools/list");
  const forwardedBody: unknown = await forwarded.clone().json();
  assert.equal(
    typeof forwardedBody === "object" &&
      forwardedBody !== null &&
      "method" in forwardedBody
      ? forwardedBody.method
      : undefined,
    "tools/list",
  );
});

void test("modern static, managed, and OAuth requests cross the signed Worker-to-real-Container boundary", async () => {
  const signingSecret = "internal-signing-secret-0123456789abcdef";
  const contexts: McpRequestContext[] = [];
  const receivedValues: string[] = [];
  const forwarded: Headers[] = [];
  const managed = await setupManaged();
  const app = createContainerApp({
    internalSigningSecret: signingSecret,
    expectedAudience: CONTAINER_INSTANCE_NAME,
    clock: managed.clock,
    mcpProtocolMode: "dual",
    registryFactory(context) {
      if (context !== undefined) contexts.push(context);
      return createMcpRegistry([{
        name: "worker-container-boundary",
        register(server): void {
          server.registerTool(
            "boundary_echo",
            {
              inputSchema: z.object({ value: z.string() }),
              outputSchema: z.object({ value: z.string() }),
            },
            ({ value }) => {
              receivedValues.push(value);
              return structuredToolResult({ value });
            },
          );
        },
      }]);
    },
  });
  const server = createServer(app);
  const port = await listen(server);
  const { env } = mockEnv({
    GROUNDLANE_INTERNAL_SIGNING_SECRET: signingSecret,
    __MANAGED_STORE__: managed.store,
    __MANAGED_CLOCK__: managed.clock,
    GROUNDLANE_CONTAINER: {
      getByName() {
        return {
          start: () => Promise.resolve(),
          fetch: async (request: Request) => {
            forwarded.push(new Headers(request.headers));
            const source = new URL(request.url);
            const body = request.method === "GET" || request.method === "HEAD"
              ? undefined
              : await request.arrayBuffer();
            return fetch(`http://127.0.0.1:${String(port)}${source.pathname}${source.search}`, {
              method: request.method,
              headers: request.headers,
              ...(body === undefined ? {} : { body }),
              signal: request.signal,
            });
          },
        };
      },
    },
  });

  try {
    const oauthToken = await fetchOAuthAccessToken(env);
    const cases = [
      { label: "static", token: LEGACY },
      { label: "managed", token: managed.rawToken },
      { label: "oauth", token: oauthToken },
    ];
    for (const [index, entry] of cases.entries()) {
      const body = {
        jsonrpc: "2.0",
        id: index + 1,
        method: "tools/call",
        params: {
          name: "boundary_echo",
          arguments: { value: entry.label },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_MODERN_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": { name: "boundary-test", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      };
      const response = await handleWorkerRequest(
        new Request("https://groundlane.test/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${entry.token}`,
            "content-type": "application/json",
            "mcp-protocol-version": MCP_MODERN_PROTOCOL_VERSION,
            "mcp-method": "tools/call",
            "mcp-name": "boundary_echo",
            "x-groundlane-internal-context": "caller-forged-context",
            "x-groundlane-principal": "attacker",
            "x-request-id": "caller-forged-request-id",
          },
          body: JSON.stringify(body),
        }),
        env,
        subtle,
        ctx,
      );
      assert.equal(response.status, 200, entry.label);
      const payload = z.object({
        result: z.object({
          structuredContent: z.object({ value: z.string() }),
        }),
      }).passthrough().parse(await response.json());
      assert.equal(payload.result.structuredContent.value, entry.label);
    }

    assert.deepEqual(receivedValues, ["static", "managed", "oauth"]);
    assert.deepEqual(contexts.map((value) => value.principal.authMethod), [
      "static_bearer",
      "managed_token",
      "oauth",
    ]);
    assert.equal(contexts[0]?.credentialBinding, "static:legacy");
    assert.equal(contexts[1]?.credentialBinding, `managed:${managed.id}`);
    assert.match(contexts[2]?.credentialBinding ?? "", /^oauth:/u);
    for (const headers of forwarded) {
      assert.equal(headers.get("authorization"), null);
      assert.equal(headers.get("x-groundlane-principal"), null);
      assert.notEqual(headers.get("x-request-id"), "caller-forged-request-id");
      assert.match(headers.get(INTERNAL_CONTEXT_HEADER) ?? "", /^v1\./u);
      assert.equal(headers.get("mcp-protocol-version"), MCP_MODERN_PROTOCOL_VERSION);
      assert.equal(headers.get("mcp-method"), "tools/call");
      assert.equal(headers.get("mcp-name"), "boundary_echo");
    }
  } finally {
    await close(server);
  }
});

void test("signed-context proxy awaits container start before forwarding", async () => {
  let running = false;
  const { env } = mockEnv({
    GROUNDLANE_INTERNAL_SIGNING_SECRET: "internal-signing-secret-0123456789abcdef",
    GROUNDLANE_CONTAINER: {
      getByName() {
        return {
          start: async () => {
            await Promise.resolve();
            running = true;
          },
          fetch: () => {
            if (!running) {
              throw new Error("The container is not running, consider calling start()");
            }
            return Promise.resolve(Response.json({ ok: true }));
          },
        };
      },
    },
  });

  const response = await handleWorkerRequest(
    new Request("https://groundlane.test/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${LEGACY}` },
      body: "{}",
    }),
    env,
    subtle,
    ctx,
  );

  assert.equal(response.status, 200);
  assert.equal(running, true);
});
