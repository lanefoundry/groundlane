import {
  createStaticPrincipal,
  sanitizeCallerPrincipalHeaders,
  type AuthenticatedPrincipal,
  type TimingSafeSubtleCrypto,
  type WorkerAuthProfile,
} from "./auth.js";
import type { ManagedClock } from "./managed-tokens.js";

export const INTERNAL_CONTEXT_HEADER = "x-groundlane-internal-context";
export const INTERNAL_REQUEST_ID_HEADER = "x-request-id";

/** Caller-supplied headers stripped before minting/forwarding (PRD 707). */
export const CALLER_INTERNAL_HEADERS: readonly string[] = [
  INTERNAL_CONTEXT_HEADER,
  "x-groundlane-internal-auth",
  "x-internal-auth",
  "x-groundlane-container-auth",
];

export const INTERNAL_ISSUER = "groundlane-worker";
export const INTERNAL_MAX_TTL_MS = 60_000;
export const INTERNAL_DEFAULT_TTL_MS = 30_000;
/**
 * Tolerated clock skew for iat: a freshly started container's clock can trail
 * the Worker's by a little, which must not reject a token minted a moment ago.
 * exp gets no allowance.
 */
export const INTERNAL_CLOCK_SKEW_MS = 5_000;

export interface InternalContextPayload {
  readonly iss: string;
  readonly aud: string;
  readonly iat: number;
  readonly exp: number;
  readonly method: string;
  readonly path: string;
  readonly requestId: string;
  readonly principal: AuthenticatedPrincipal;
  readonly credentialBinding: string;
  readonly purpose?: string;
  readonly bodySha256?: string;
}

function bytesToHex(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let out = "";
  for (const b of view) out += b.toString(16).padStart(2, "0");
  return out;
}

function base64UrlEncodeString(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const a = bytes[i] as number;
    const b = bytes[i + 1] as number;
    const c = bytes[i + 2] as number;
    const n = (a << 16) | (b << 8) | c;
    out += alphabet[(n >>> 18) & 63];
    out += alphabet[(n >>> 12) & 63];
    out += alphabet[(n >>> 6) & 63];
    out += alphabet[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const a = bytes[i] as number;
    const n = a << 16;
    out += alphabet[(n >>> 18) & 63];
    out += alphabet[(n >>> 12) & 63];
  } else if (rest === 2) {
    const a = bytes[i] as number;
    const b = bytes[i + 1] as number;
    const n = (a << 16) | (b << 8);
    out += alphabet[(n >>> 18) & 63];
    out += alphabet[(n >>> 12) & 63];
    out += alphabet[(n >>> 6) & 63];
  }
  return out;
}

function base64UrlDecodeToString(input: string): string | null {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const rev = new Map<string, number>();
  for (let i = 0; i < alphabet.length; i += 1) rev.set(alphabet[i] as string, i);
  if (input.length === 0 || input.length % 4 === 1) return null;
  const bytes: number[] = [];
  let i = 0;
  for (; i + 3 < input.length; i += 4) {
    const a = rev.get(input[i] as string);
    const b = rev.get(input[i + 1] as string);
    const c = rev.get(input[i + 2] as string);
    const d = rev.get(input[i + 3] as string);
    if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    bytes.push((n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  }
  const rest = input.length - i;
  if (rest === 2) {
    const a = rev.get(input[i] as string);
    const b = rev.get(input[i + 1] as string);
    if (a === undefined || b === undefined) return null;
    const n = (a << 18) | (b << 12);
    bytes.push((n >>> 16) & 255);
  } else if (rest === 3) {
    const a = rev.get(input[i] as string);
    const b = rev.get(input[i + 1] as string);
    const c = rev.get(input[i + 2] as string);
    if (a === undefined || b === undefined || c === undefined) return null;
    const n = (a << 18) | (b << 12) | (c << 6);
    bytes.push((n >>> 16) & 255, (n >>> 8) & 255);
  } else if (rest !== 0) {
    return null;
  }
  try {
    return new TextDecoder().decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

async function computeSignature(
  payloadB64: string,
  signingSecret: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payloadB64));
  return bytesToHex(signature);
}

/**
 * Strip caller-supplied internal-auth headers AND caller principal override
 * headers (PRD 693/707). MUST run before any internal context is minted.
 */
export function stripCallerInternalHeaders(request: Request): Request {
  const headers = sanitizeCallerPrincipalHeaders(request.headers);
  for (const name of CALLER_INTERNAL_HEADERS) headers.delete(name);
  return new Request(request, { headers });
}

export async function mintInternalContext(
  options: {
    issuer?: string;
    signingSecret: string;
    audience: string;
    method: string;
    path: string;
    requestId: string;
    principal: AuthenticatedPrincipal;
    credentialBinding: string;
    ttlMs?: number;
    purpose?: string;
    bodySha256?: string;
  },
  subtle: TimingSafeSubtleCrypto,
  clock: ManagedClock,
): Promise<string> {
  void subtle;
  if (options.signingSecret.length === 0) {
    throw new Error("signing secret is required");
  }
  const issuer = options.issuer ?? INTERNAL_ISSUER;
  if (!/^[a-z0-9._-]{1,64}$/u.test(issuer)) {
    throw new Error("invalid issuer");
  }
  if (options.audience.length === 0 || options.audience.length > 128) {
    throw new Error("invalid audience");
  }
  if (options.requestId.length === 0 || options.requestId.length > 128) {
    throw new Error("invalid request id");
  }
  if (options.principal.principalId !== "owner") {
    throw new Error("invalid principal");
  }
  if (options.principal.scopes.length === 0 || options.principal.scopes.length > 32) {
    throw new Error("invalid principal scopes");
  }
  if (
    options.credentialBinding.length === 0 ||
    options.credentialBinding.length > 256
  ) {
    throw new Error("invalid credential binding");
  }
  if ((options.purpose === undefined) !== (options.bodySha256 === undefined)) {
    throw new Error("purpose and body digest must be provided together");
  }
  if (options.purpose !== undefined &&
      (!/^[a-z0-9._-]{1,64}$/u.test(options.purpose) ||
       !/^sha256-[a-f0-9]{64}$/u.test(options.bodySha256 ?? ""))) {
    throw new Error("invalid internal body binding");
  }
  const ttl = options.ttlMs ?? INTERNAL_DEFAULT_TTL_MS;
  if (!Number.isInteger(ttl) || ttl <= 0 || ttl > INTERNAL_MAX_TTL_MS) {
    throw new Error("ttl must be 1..60000 ms");
  }
  const now = clock.now();
  const payload: InternalContextPayload = {
    iss: issuer,
    aud: options.audience,
    iat: now,
    exp: now + ttl,
    method: options.method.toUpperCase(),
    path: options.path,
    requestId: options.requestId,
    principal: options.principal,
    credentialBinding: options.credentialBinding,
    ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
    ...(options.bodySha256 === undefined ? {} : { bodySha256: options.bodySha256 }),
  };
  const payloadB64 = base64UrlEncodeString(JSON.stringify(payload));
  const sig = await computeSignature(payloadB64, options.signingSecret);
  return `v1.${payloadB64}.${sig}`;
}

export interface VerifyInternalOptions {
  readonly signingSecret: string;
  readonly expectedIssuer?: string | undefined;
  readonly expectedAudience: string;
  readonly expectedMethod: string;
  readonly expectedPath: string;
  readonly expectedRequestId?: string | undefined;
  readonly expectedPurpose?: string | undefined;
  readonly expectedBodySha256?: string | undefined;
}

/**
 * Container-side verification (PRD 707). Rejects forged, expired, wrong
 * audience, wrong method/path/request binding and missing contexts. Raw
 * caller credentials never cross this boundary.
 */
export async function verifyInternalContext(
  token: string | null,
  options: VerifyInternalOptions,
  subtle: TimingSafeSubtleCrypto,
  clock: ManagedClock,
): Promise<{ ok: true; payload: InternalContextPayload } | { ok: false; reason: string }> {
  if (token === null || token.length === 0) return { ok: false, reason: "missing_context" };
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return { ok: false, reason: "malformed" };
  const payloadB64 = parts[1] as string;
  const presentedSig = parts[2] as string;
  if (options.signingSecret.length === 0) return { ok: false, reason: "missing_secret" };
  const expectedSig = await computeSignature(payloadB64, options.signingSecret);
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    subtle.digest("SHA-256", encoder.encode(presentedSig)),
    subtle.digest("SHA-256", encoder.encode(expectedSig)),
  ]);
  if (!subtle.timingSafeEqual(a, b) || presentedSig !== expectedSig) {
    // Constant-time digest compare first; exact string check second to avoid
    // hex-prefix confusion. Either failure is a forgery.
    if (presentedSig.length !== expectedSig.length) return { ok: false, reason: "forged" };
    // Re-check timing-safe on raw bytes for fixed-length hex.
    if (!subtle.timingSafeEqual(a, b)) return { ok: false, reason: "forged" };
    return { ok: false, reason: "forged" };
  }
  const json = base64UrlDecodeToString(payloadB64);
  if (json === null) return { ok: false, reason: "malformed" };
  let decoded: unknown;
  try {
    decoded = JSON.parse(json) as unknown;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (typeof decoded !== "object" || decoded === null) {
    return { ok: false, reason: "malformed" };
  }
  const payload = decoded as Partial<InternalContextPayload>;
  if (payload.iss !== (options.expectedIssuer ?? INTERNAL_ISSUER)) return { ok: false, reason: "issuer" };
  if (payload.aud !== options.expectedAudience) return { ok: false, reason: "audience" };
  if (payload.method !== options.expectedMethod.toUpperCase()) return { ok: false, reason: "method" };
  if (payload.path !== options.expectedPath) return { ok: false, reason: "path" };
  if (typeof payload.requestId !== "string" || payload.requestId.length === 0) {
    return { ok: false, reason: "request_binding" };
  }
  if (
    typeof payload.principal !== "object" ||
    payload.principal === null ||
    payload.principal.principalId !== "owner" ||
    !["static_bearer", "managed_token", "oauth"].includes(payload.principal.authMethod) ||
    !Array.isArray(payload.principal.scopes) ||
    payload.principal.scopes.length === 0 ||
    payload.principal.scopes.length > 32 ||
    payload.principal.scopes.some((scope) => typeof scope !== "string" || scope.length === 0 || scope.length > 128)
  ) {
    return { ok: false, reason: "principal" };
  }
  if (!(payload.purpose === undefined ||
      (typeof payload.purpose === "string" && /^[a-z0-9._-]{1,64}$/u.test(payload.purpose)))) {
    return { ok: false, reason: "purpose" };
  }
  if (!(payload.bodySha256 === undefined ||
      (typeof payload.bodySha256 === "string" && /^sha256-[a-f0-9]{64}$/u.test(payload.bodySha256)))) {
    return { ok: false, reason: "body_binding" };
  }
  if (options.expectedPurpose !== undefined && payload.purpose !== options.expectedPurpose) {
    return { ok: false, reason: "purpose" };
  }
  if (options.expectedBodySha256 !== undefined && payload.bodySha256 !== options.expectedBodySha256) {
    return { ok: false, reason: "body_binding" };
  }
  if (
    typeof payload.credentialBinding !== "string" ||
    payload.credentialBinding.length === 0 ||
    payload.credentialBinding.length > 256
  ) {
    return { ok: false, reason: "credential_binding" };
  }
  if (options.expectedRequestId !== undefined && payload.requestId !== options.expectedRequestId) {
    return { ok: false, reason: "request_binding" };
  }
  const now = clock.now();
  if (typeof payload.iat !== "number" || typeof payload.exp !== "number" || !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp)) {
    return { ok: false, reason: "time" };
  }
  if (payload.iat > now + INTERNAL_CLOCK_SKEW_MS) return { ok: false, reason: "not_yet_valid" };
  if (now >= payload.exp) return { ok: false, reason: "expired" };
  if (payload.exp - payload.iat > INTERNAL_MAX_TTL_MS) return { ok: false, reason: "ttl" };
  return { ok: true, payload: payload as InternalContextPayload };
}

/**
 * Build the Worker->Container request (PRD 707): strip caller headers, drop
 * the raw Authorization credential, attach the bounded internal context and
 * the request ID. The raw data-plane/OAuth credential never crosses.
 */
export function buildContainerRequestWithInternalContext(
  original: Request,
  internalToken: string,
  requestId: string,
): Request {
  const stripped = stripCallerInternalHeaders(original);
  const headers = new Headers(stripped.headers);
  headers.delete("authorization");
  headers.set(INTERNAL_CONTEXT_HEADER, internalToken);
  headers.set(INTERNAL_REQUEST_ID_HEADER, requestId);
  return new Request(stripped, { headers });
}

export interface ContainerAuthDecision {
  readonly ok: boolean;
  readonly reason: string;
  readonly principal?: AuthenticatedPrincipal;
  readonly credentialBinding?: string;
}

/**
 * Container listener auth (PRD 708). In `worker_internal_context` mode every
 * raw bearer fallback is rejected; only a verified internal context passes.
 * In `local_static` mode the legacy static bearer is accepted.
 */
export async function verifyContainerAuth(
  request: Request,
  profile: WorkerAuthProfile,
  options: {
    legacyToken?: string | undefined;
    signingSecret?: string | undefined;
    expectedAudience: string;
    expectedMethod: string;
    expectedPath: string;
    expectedPurpose?: string;
    expectedBodySha256?: string;
  },
  subtle: TimingSafeSubtleCrypto,
  clock: ManagedClock,
): Promise<ContainerAuthDecision> {
  if (profile === "worker_internal_context") {
    const token = request.headers.get(INTERNAL_CONTEXT_HEADER);
    const requestIdHeader = request.headers.get(INTERNAL_REQUEST_ID_HEADER);
    const verified = await verifyInternalContext(
      token,
      {
        signingSecret: options.signingSecret ?? "",
        expectedAudience: options.expectedAudience,
        expectedMethod: options.expectedMethod,
        expectedPath: options.expectedPath,
        ...(requestIdHeader === null ? {} : { expectedRequestId: requestIdHeader }),
        ...(options.expectedPurpose === undefined ? {} : { expectedPurpose: options.expectedPurpose }),
        ...(options.expectedBodySha256 === undefined ? {} : { expectedBodySha256: options.expectedBodySha256 }),
      },
      subtle,
      clock,
    );
    if (!verified.ok) return { ok: false, reason: verified.reason };
    if (request.headers.has("authorization")) {
      return { ok: false, reason: "raw_bearer_rejected" };
    }
    return {
      ok: true,
      reason: "internal_context",
      principal: verified.payload.principal,
      credentialBinding: verified.payload.credentialBinding,
    };
  }
  const authorization = request.headers.get("authorization");
  if (authorization === null) return { ok: false, reason: "missing_bearer" };
  const expected = options.legacyToken ?? "";
  if (expected.length === 0) return { ok: false, reason: "missing_secret" };
  const { timingSafeTokenEqual, parseBearerToken } = await import("./auth.js");
  const candidate = parseBearerToken(authorization) ?? "";
  const matches = await timingSafeTokenEqual(candidate, expected, subtle);
  return matches
    ? {
        ok: true,
        reason: "legacy",
        principal: createStaticPrincipal(),
        credentialBinding: "static:legacy",
      }
    : { ok: false, reason: "invalid_bearer" };
}
