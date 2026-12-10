import {
  hasValidBearerToken,
  isAdminCredentialsPath,
  isBearerEqualToSecret,
  isMcpPath,
  isOAuthPath,
  isReadyzPath,
  isRegisterPath,
  parseBearerToken,
  resolveWorkerAuthProfile,
  createStaticPrincipal,
  type TimingSafeSubtleCrypto,
  type AuthenticatedPrincipal,
} from "./auth.js";
import {
  BoundedAuditLog,
  isManagedTokenFormat,
  authenticateManagedToken,
  ManagedTokenError,
  RotateIdempotencyStore,
  systemUtcClock,
  type ManagedClock,
  type ManagedTokenStore,
} from "./managed-tokens.js";
import { handleAdminCredentialsRequest } from "./admin-credentials.js";
import { D1ManagedTokenStore } from "./d1-managed-store.js";
import { maybeHandleEdgeTasks } from "./tasks-runtime.js";
import { maybeHandleEdgeDocumentJobs } from "./document-job-runtime.js";
import {
  edgeArtifactErrorResponse,
  maybeHandleEdgeArtifacts,
  maybePrepareArtifactParseRequest,
} from "./artifact-runtime.js";
import { INTERNAL_ARTIFACT_PURPOSE } from "../mcp/artifact-bridge.js";
import { jsonError } from "./http.js";
import {
  mcpBodyTooLargeResponse,
  mcpInvalidMetaResponse,
  mcpRoutingRejectionResponse,
  missingRequestMetaVersion,
  validateMcpRoutingHeaders,
} from "../core/mcp-routing.js";
import {
  buildContainerRequestWithInternalContext,
  mintInternalContext,
  stripCallerInternalHeaders,
} from "./internal-context.js";
import { buildOAuthProvider, mcpResourceFor } from "./oauth.js";
import {
  CONTAINER_INSTANCE_NAME,
  ensureContainerStarted,
  proxyToContainer,
  requestWithId,
  type WorkerEnv,
} from "./proxy.js";
import { handleLiteMcpRequest } from "./lite-mcp-transport.js";
import { createLiteGroundlaneServices, type LiteEnvBindings } from "../lite-composition.js";
import { parseConfig } from "../config.js";

export { CONTAINER_INSTANCE_NAME, type WorkerEnv } from "./proxy.js";

let cachedLiteServices: import("../provider-factories.js").GroundlaneServices | undefined;

type ExtendedEnv = WorkerEnv & {
  GROUNDLANE_ADMIN_TOKEN?: string;
  GROUNDLANE_INTERNAL_SIGNING_SECRET?: string;
  GROUNDLANE_MODE?: string;
  MANAGED_TOKEN_D1?: D1Database;
  GROUNDLANE_ARTIFACTS?: R2Bucket;
  USAGE_LOG?: AnalyticsEngineDataset;
  ERROR_LOG?: AnalyticsEngineDataset;
  __MANAGED_STORE__?: ManagedTokenStore | null;
  __MANAGED_CLOCK__?: ManagedClock;
  __ADMIN_AUDIT__?: BoundedAuditLog;
  __ADMIN_IDEMPOTENCY__?: RotateIdempotencyStore;
};

const sharedAdminAudit = new BoundedAuditLog();
const sharedRotateIdempotency = new RotateIdempotencyStore();
const MCP_EDGE_BODY_LIMIT_BYTES = 1024 * 1024;

async function readBoundedMcpBody(
  request: Request,
): Promise<{ tooLarge: boolean; text: string }> {
  const body = request.clone().body;
  if (body === null) return { tooLarge: false, text: "" };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MCP_EDGE_BODY_LIMIT_BYTES) {
        // A cloned Request body is a tee. Awaiting cancellation of one branch
        // can wait for the untouched forwarding branch and deadlock the edge
        // rejection path, so signal cancellation without awaiting it.
        void reader.cancel("MCP edge body limit exceeded");
        return { tooLarge: true, text: "" };
      }
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
    return { tooLarge: false, text };
  } finally {
    reader.releaseLock();
  }
}

async function validateMcpEdgeRequest(
  request: Request,
  requestId: string,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (url.pathname !== "/mcp" || request.method !== "POST") return undefined;

  const mediaType = request.headers.get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (mediaType !== "application/json") return undefined;

  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    const bytes = Number(declaredLength);
    if (Number.isFinite(bytes) && bytes > MCP_EDGE_BODY_LIMIT_BYTES) {
      return mcpBodyTooLargeResponse(requestId);
    }
  }

  const bounded = await readBoundedMcpBody(request);
  if (bounded.tooLarge) {
    return mcpBodyTooLargeResponse(requestId);
  }
  let body: unknown;
  try {
    body = JSON.parse(bounded.text) as unknown;
  } catch {
    // The authenticated Container remains the source of truth for JSON-RPC
    // parsing errors. Edge validation only rejects proven header/body drift.
    return undefined;
  }
  const routingHeaders = {
    protocolVersion: request.headers.get("mcp-protocol-version") ?? undefined,
    method: request.headers.get("mcp-method") ?? undefined,
    name: request.headers.get("mcp-name") ?? undefined,
  };
  const missingMeta = missingRequestMetaVersion(routingHeaders, body);
  const rejected = validateMcpRoutingHeaders(
    request.method,
    routingHeaders,
    body,
  );
  if (rejected !== undefined && missingMeta !== undefined) {
    // Same SEP-2575 carve-out as the Container: a coherent header set with
    // _meta missing (or its protocol version missing) is Invalid params,
    // not routing drift.
    return mcpInvalidMetaResponse(requestId, body, missingMeta);
  }
  return rejected === undefined
    ? undefined
    : mcpRoutingRejectionResponse(rejected, requestId, body);
}

function getManagedStore(env: ExtendedEnv): ManagedTokenStore | null {
  if ("__MANAGED_STORE__" in env) {
    return env.__MANAGED_STORE__ ?? null;
  }
  // Production path: D1-backed registry when the binding is provisioned.
  // Absent binding stays fail-closed (managed_unavailable), never falling
  // back to a static bearer.
  if (env.MANAGED_TOKEN_D1 !== undefined) {
    return new D1ManagedTokenStore(env.MANAGED_TOKEN_D1);
  }
  return null;
}

function getManagedClock(env: ExtendedEnv): ManagedClock {
  return env.__MANAGED_CLOCK__ ?? systemUtcClock();
}

function getAdminAudit(env: ExtendedEnv): BoundedAuditLog {
  return env.__ADMIN_AUDIT__ ?? sharedAdminAudit;
}

function getAdminIdempotency(env: ExtendedEnv): RotateIdempotencyStore {
  return env.__ADMIN_IDEMPOTENCY__ ?? sharedRotateIdempotency;
}

async function isAdminBearer(
  request: Request,
  env: ExtendedEnv,
  subtle: TimingSafeSubtleCrypto,
): Promise<boolean> {
  const expected = env.GROUNDLANE_ADMIN_TOKEN ?? "";
  return isBearerEqualToSecret(request.headers.get("authorization"), expected, subtle);
}

function isLiteMode(env: ExtendedEnv): boolean {
  return env.GROUNDLANE_MODE === "lite";
}

function getLiteServices(env: ExtendedEnv): import("../provider-factories.js").GroundlaneServices {
  if (cachedLiteServices !== undefined) return cachedLiteServices;
  const envRecord: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") envRecord[key] = value;
  }
  const config = parseConfig(envRecord);
  const bindings: LiteEnvBindings = {
    d1: env.MANAGED_TOKEN_D1 as unknown as import("../worker/d1-managed-store.js").D1DatabaseLike,
    r2: env.GROUNDLANE_ARTIFACTS as unknown as import("../worker/r2-immutable-blob.js").R2BucketLike,
    // Readonly arrays in the writer interface; the binding accepts the same shape at runtime.
    usageLog: env.USAGE_LOG as unknown as LiteEnvBindings["usageLog"],
    errorLog: env.ERROR_LOG as unknown as LiteEnvBindings["errorLog"],
  };
  cachedLiteServices = createLiteGroundlaneServices(config, bindings);
  return cachedLiteServices;
}

async function handleLiteDataPlane(
  request: Request,
  env: ExtendedEnv,
  requestId: string,
  principal: AuthenticatedPrincipal,
  credentialBinding: string,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/mcp" || request.method !== "POST") {
    return jsonError(404, "not_found", "Route not found in lite mode", requestId);
  }
  const edgeRejection = await validateMcpEdgeRequest(request, requestId);
  if (edgeRejection !== undefined) return edgeRejection;

  let services;
  try {
    services = getLiteServices(env);
  } catch (err) {
    console.error("lite services init failed", err);
    return jsonError(500, "lite_init_error", String(err), requestId);
  }
  try {
    return await handleLiteMcpRequest(request, services.registryFactory, {
      principal,
      credentialBinding,
    });
  } catch (err) {
    console.error("lite mcp request failed", err);
    return jsonError(500, "internal_error", String(err), requestId);
  }
}

async function proxyDataPlane(
  request: Request,
  env: ExtendedEnv,
  requestId: string,
  subtle: TimingSafeSubtleCrypto,
  principal: AuthenticatedPrincipal,
  credentialBinding: string,
): Promise<Response> {
  if (isLiteMode(env)) {
    return handleLiteDataPlane(request, env, requestId, principal, credentialBinding);
  }
  const edgeRejection = await validateMcpEdgeRequest(request, requestId);
  if (edgeRejection !== undefined) return edgeRejection;
  const documentJob = await maybeHandleEdgeDocumentJobs(request, env, principal, credentialBinding, requestId);
  if (documentJob !== undefined) return documentJob;
  const edgeArtifact = await maybeHandleEdgeArtifacts(
    request,
    env,
    principal,
    credentialBinding,
    requestId,
  );
  if (edgeArtifact !== undefined) return edgeArtifact;
  let artifactParseRequest: Request | undefined;
  try {
    artifactParseRequest = await maybePrepareArtifactParseRequest(
      request,
      env,
      principal,
      credentialBinding,
    );
  } catch (error) {
    return edgeArtifactErrorResponse(request, error, requestId);
  }
  const edgeTask = await maybeHandleEdgeTasks(
    request,
    env,
    principal,
    credentialBinding,
    requestId,
  );
  if (edgeTask !== undefined) return edgeTask;
  const profile = resolveWorkerAuthProfile({
    ...(env.GROUNDLANE_INTERNAL_SIGNING_SECRET === undefined
      ? {}
      : { GROUNDLANE_INTERNAL_SIGNING_SECRET: env.GROUNDLANE_INTERNAL_SIGNING_SECRET }),
  });
  const sanitized = stripCallerInternalHeaders(artifactParseRequest ?? request);
  if (profile === "worker_internal_context") {
    const signingSecret = env.GROUNDLANE_INTERNAL_SIGNING_SECRET ?? "";
    if (signingSecret.length === 0) {
      return jsonError(503, "internal_context_unavailable", "Internal context is not configured", requestId);
    }
    const url = new URL(sanitized.url);
    let bodySha256: string | undefined;
    if (artifactParseRequest !== undefined) {
      const body = new Uint8Array(await artifactParseRequest.clone().arrayBuffer());
      const digest = await crypto.subtle.digest("SHA-256", body);
      bodySha256 = `sha256-${[...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
    }
    try {
      const container = env.GROUNDLANE_CONTAINER.getByName(CONTAINER_INSTANCE_NAME);
      await ensureContainerStarted(container);
      // Mint only once the container is up: a cold start during a rollout can
      // outlast the token's TTL, and the container would reject it as expired.
      const token = await mintInternalContext(
        {
          signingSecret,
          audience: CONTAINER_INSTANCE_NAME,
          method: request.method,
          path: url.pathname,
          requestId,
          principal,
          credentialBinding,
          ...(bodySha256 === undefined
            ? {}
            : { purpose: INTERNAL_ARTIFACT_PURPOSE, bodySha256 }),
        },
        subtle,
        getManagedClock(env),
      );
      const forContainer = buildContainerRequestWithInternalContext(sanitized, token, requestId);
      const response = await container.fetch(forContainer);
      const headers = new Headers(response.headers);
      headers.set("x-request-id", requestId);
      return new Response(response.body, { status: response.status, headers });
    } catch (error: unknown) {
      if (request.signal.aborted) throw error;
      return jsonError(502, "container_unavailable", "The MCP runtime is unavailable", requestId);
    }
  }
  return proxyToContainer(sanitized, env, requestId);
}

async function authenticateManagedRequest(
  request: Request,
  env: ExtendedEnv,
  subtle: TimingSafeSubtleCrypto,
): Promise<
  | { ok: true; principal: AuthenticatedPrincipal }
  | { ok: false; response: Response }
> {
  const authorization = request.headers.get("authorization");
  const token = parseBearerToken(authorization);
  // This helper is only called for managed-format bearers; non-managed callers
  // are handled by the static/OAuth paths.
  if (token === undefined || !isManagedTokenFormat(token)) {
    const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
    return {
      ok: false,
      response: jsonError(401, "unauthorized", "A valid bearer token is required", requestId, {
        "www-authenticate": 'Bearer realm="groundlane"',
      }),
    };
  }
  const store = getManagedStore(env);
  const requestId = crypto.randomUUID();
  if (store === null) {
    return {
      ok: false,
      response: jsonError(503, "managed_unavailable", "Managed tokens are unavailable", requestId),
    };
  }
  try {
    const principal = await authenticateManagedToken(token, store, subtle, getManagedClock(env));
    if (principal === null) {
      return {
        ok: false,
        response: jsonError(401, "unauthorized", "A valid bearer token is required", requestId, {
          "www-authenticate": 'Bearer realm="groundlane"',
        }),
      };
    }
    return { ok: true, principal };
  } catch (error) {
    if (error instanceof ManagedTokenError && error.code === "storage_unavailable") {
      return {
        ok: false,
        response: jsonError(503, "store_unavailable", "Auth store is unavailable", requestId),
      };
    }
    throw error;
  }
}

const OAUTH_MANAGED_PATH_PREFIXES = ["/authorize", "/token", "/register", "/.well-known/oauth"];

function isOAuthManagedPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    OAUTH_MANAGED_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  );
}

async function hasValidStaticBearerToken(
  request: Request,
  env: Pick<WorkerEnv, "GROUNDLANE_AUTH_TOKEN">,
  subtle: TimingSafeSubtleCrypto,
): Promise<boolean> {
  return (
    env.GROUNDLANE_AUTH_TOKEN.length > 0 &&
    (await hasValidBearerToken(
      request.headers.get("authorization"),
      env.GROUNDLANE_AUTH_TOKEN,
      subtle,
    ))
  );
}

function healthResponse(requestId: string): Response {
  return Response.json(
    { status: "ok", service: "groundlane-worker", requestId },
    { headers: { "x-request-id": requestId } },
  );
}

export async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  subtle: TimingSafeSubtleCrypto,
  ctx: ExecutionContext,
): Promise<Response> {
  const requestId = crypto.randomUUID();
  const url = new URL(request.url);
  const { pathname } = url;
  const extended = env as ExtendedEnv;

  if (pathname === "/healthz" && request.method === "GET") {
    return healthResponse(requestId);
  }

  // PRD 709: credential-management API is admin-only, never forwarded.
  if (isAdminCredentialsPath(pathname)) {
    return handleAdminCredentialsRequest(request, {
      env: {
        ...(extended.GROUNDLANE_ADMIN_TOKEN === undefined
          ? {}
          : { GROUNDLANE_ADMIN_TOKEN: extended.GROUNDLANE_ADMIN_TOKEN }),
      },
      store: getManagedStore(extended),
      audit: getAdminAudit(extended),
      idempotency: getAdminIdempotency(extended),
      subtle,
      clock: getManagedClock(extended),
    });
  }

  // PRD 695 exact-secret route guard: admin bearer never unlocks data-plane
  // routes (/mcp, /readyz, OAuth endpoints, /register).
  if (await isAdminBearer(request, extended, subtle)) {
    if (
      isMcpPath(pathname) ||
      isReadyzPath(pathname) ||
      isOAuthPath(pathname) ||
      isRegisterPath(pathname) ||
      pathname.startsWith("/.well-known/oauth") ||
      pathname === "/mcp"
    ) {
      return jsonError(403, "forbidden", "Admin token cannot access this route", requestId);
    }
    return jsonError(403, "forbidden", "Admin token cannot access this route", requestId);
  }

  if (isReadyzPath(pathname) && request.method === "GET") {
    if (await hasValidStaticBearerToken(request, env, subtle)) {
      return proxyDataPlane(
        request,
        extended,
        requestId,
        subtle,
        createStaticPrincipal(),
        "static:legacy",
      );
    }
    const candidate = parseBearerToken(request.headers.get("authorization"));
    if (candidate !== undefined && isManagedTokenFormat(candidate)) {
      const checked = await authenticateManagedRequest(request, extended, subtle);
      if (!checked.ok) return checked.response;
      return proxyDataPlane(
        request,
        extended,
        requestId,
        subtle,
        checked.principal,
        `managed:${checked.principal.credentialId ?? "unknown"}`,
      );
    }
    return jsonError(
      401,
      "unauthorized",
      "A valid bearer token is required",
      requestId,
      { "www-authenticate": 'Bearer realm="groundlane"' },
    );
  }

  if (isRegisterPath(pathname) && !(await hasValidStaticBearerToken(request, env, subtle))) {
    return jsonError(
      401,
      "unauthorized",
      "A valid bearer token is required",
      requestId,
      { "www-authenticate": 'Bearer realm="groundlane"' },
    );
  }

  // Headless/CLI clients (Codex, Claude Code, scheduled cloud automation):
  // unchanged static-token path, checked first so their behavior never
  // depends on the OAuth layer below.
  if (isMcpPath(pathname) && (await hasValidStaticBearerToken(request, env, subtle))) {
    return proxyDataPlane(
      request,
      extended,
      requestId,
      subtle,
      createStaticPrincipal(),
      "static:legacy",
    );
  }

  if (isMcpPath(pathname)) {
    const candidate = parseBearerToken(request.headers.get("authorization"));
    if (candidate !== undefined && isManagedTokenFormat(candidate)) {
      const checked = await authenticateManagedRequest(request, extended, subtle);
      if (!checked.ok) return checked.response;
      return proxyDataPlane(
        request,
        extended,
        requestId,
        subtle,
        checked.principal,
        `managed:${checked.principal.credentialId ?? "unknown"}`,
      );
    }
  }

  // Interactive cloud connectors (claude.ai, ChatGPT): OAuth 2.1. Also
  // handles /mcp requests that failed the legacy check above, so an
  // OAuth-issued bearer token still works on the same route.
  if (isOAuthManagedPath(pathname)) {
    const sanitized = stripCallerInternalHeaders(request);
    return buildOAuthProvider(
      subtle,
      mcpResourceFor(request.url),
      (oauthRequest, oauthEnv, principal, credentialBinding) =>
        proxyDataPlane(
          oauthRequest,
          oauthEnv,
          requestId,
          subtle,
          principal,
          credentialBinding,
        ),
    ).fetch(requestWithId(sanitized, requestId), env, ctx);
  }

  return jsonError(404, "not_found", "Route not found", requestId);
}
