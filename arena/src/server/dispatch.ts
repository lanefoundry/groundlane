import type { NormalizedSearchResult } from '#/lib/types'
import { normalizeSearchResults } from './normalize'

const DEFAULT_TIMEOUT_MS = 20_000
const MAX_ERROR_MESSAGE_CHARS = 200

export type ProviderSearchOutcome =
  | { ok: true; items: unknown[]; latencyMs: number }
  | { ok: false; errorCode: string; errorMessage: string; latencyMs: number }

/** Runs one fixture query against one pinned provider. Never rejects. */
export type ProviderSearch = (
  providerId: string,
  query: string,
) => Promise<ProviderSearchOutcome>

export interface GroundlaneSearchConfig {
  /** Groundlane MCP endpoint, e.g. https://example.workers.dev/mcp */
  endpoint: string
  authToken: string
  /** A Service Binding's fetch in production; global fetch otherwise. */
  fetch: (input: string, init: RequestInit) => Promise<Response>
  timeoutMs?: number
  now?: () => number
}

/**
 * Dispatches through Groundlane's `web_search` tool with the provider pinned,
 * so Arena never holds provider credentials or duplicates adapter code.
 */
export function createGroundlaneSearch(
  config: GroundlaneSearchConfig,
): ProviderSearch {
  const now = config.now ?? (() => Date.now())
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS

  return async (providerId, query) => {
    const started = now()
    const fail = (
      errorCode: string,
      errorMessage: string,
    ): ProviderSearchOutcome => ({
      ok: false,
      errorCode,
      errorMessage: errorMessage.slice(0, MAX_ERROR_MESSAGE_CHARS),
      latencyMs: Math.max(0, now() - started),
    })

    let response: Response
    let body: string
    try {
      response = await config.fetch(config.endpoint, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${config.authToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'web_search',
            arguments: { query, provider: providerId, maxResults: 5 },
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      body = await response.text()
    } catch (error) {
      const timedOut =
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      return timedOut
        ? fail('TIMEOUT', `No response within ${timeoutMs} ms`)
        : fail('NETWORK_ERROR', 'Request to Groundlane failed')
    }

    if (!response.ok) {
      return fail(
        `HTTP_${response.status}`,
        `Groundlane responded ${response.status}`,
      )
    }

    const envelope = parseToolEnvelope(
      body,
      response.headers.get('content-type') ?? '',
    )
    if (envelope === undefined) {
      return fail('MALFORMED_RESPONSE', 'Unrecognized Groundlane response')
    }
    if (!envelope.ok) return fail(envelope.code, envelope.message)

    return {
      ok: true,
      items: envelope.results,
      // Prefer Groundlane's own provider timing: it excludes the Arena hop.
      latencyMs: envelope.durationMs ?? Math.max(0, now() - started),
    }
  }
}

type ToolEnvelope =
  | { ok: true; results: unknown[]; durationMs: number | undefined }
  | { ok: false; code: string; message: string }

/** Reads a JSON-RPC tools/call reply delivered as JSON or as an SSE stream. */
export function parseToolEnvelope(
  body: string,
  contentType: string,
): ToolEnvelope | undefined {
  const rpc = contentType.includes('text/event-stream')
    ? lastSseJson(body)
    : safeJson(body)
  if (!isRecord(rpc)) return undefined

  if (isRecord(rpc.error)) {
    return {
      ok: false,
      code: 'MCP_ERROR',
      message: asString(rpc.error.message) ?? 'MCP request failed',
    }
  }
  if (!isRecord(rpc.result)) return undefined
  const structured = rpc.result.structuredContent
  if (!isRecord(structured)) return undefined

  if (structured.ok === false) {
    const error = isRecord(structured.error) ? structured.error : {}
    return {
      ok: false,
      code: asString(error.code) ?? 'UPSTREAM_ERROR',
      message: asString(error.message) ?? 'Provider search failed',
    }
  }
  if (structured.ok !== true || !isRecord(structured.data)) return undefined
  const { results, durationMs } = structured.data
  if (!Array.isArray(results)) return undefined
  return {
    ok: true,
    results,
    durationMs:
      typeof durationMs === 'number' && Number.isFinite(durationMs)
        ? Math.round(durationMs)
        : undefined,
  }
}

function lastSseJson(body: string): unknown {
  let last: unknown
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const parsed = safeJson(line.slice(5).trim())
    if (isRecord(parsed) && ('result' in parsed || 'error' in parsed)) {
      last = parsed
    }
  }
  return last
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export interface MatchSide {
  providerId: string
  outcome: ProviderSearchOutcome
}

export interface MatchFailure {
  providerId: string
  errorCode: string
  errorMessage: string
}

export type MatchEvaluation =
  | {
      status: 'pending'
      resultA: NormalizedSearchResult[]
      resultB: NormalizedSearchResult[]
    }
  | { status: 'invalid'; failures: MatchFailure[] }

/**
 * A match only counts when both providers return usable results. An error,
 * a timeout, or an empty result set on either side makes it invalid so a
 * one-sided comparison never reaches Elo.
 */
export function evaluateMatch(a: MatchSide, b: MatchSide): MatchEvaluation {
  const failures: MatchFailure[] = []
  const normalized = [a, b].map((side) => {
    if (!side.outcome.ok) {
      failures.push({
        providerId: side.providerId,
        errorCode: side.outcome.errorCode,
        errorMessage: side.outcome.errorMessage,
      })
      return []
    }
    const results = normalizeSearchResults(side.outcome.items)
    if (results.length === 0) {
      failures.push({
        providerId: side.providerId,
        errorCode: 'EMPTY_RESULTS',
        errorMessage: 'Provider returned no results',
      })
    }
    return results
  })
  if (failures.length > 0) return { status: 'invalid', failures }
  return {
    status: 'pending',
    resultA: normalized[0] ?? [],
    resultB: normalized[1] ?? [],
  }
}

/**
 * Optional operator allowlist (comma-separated provider ids). Arena cannot see
 * which providers the Groundlane deployment has credentials for, so without
 * this most pairings against unconfigured providers would be invalid.
 */
export function parseEligibleProviders(
  raw: string | undefined,
): ReadonlySet<string> | undefined {
  if (raw === undefined) return undefined
  const ids = raw
    .split(',')
    .map((id) => id.trim().toLowerCase())
    .filter((id) => id.length > 0)
  return ids.length === 0 ? undefined : new Set(ids)
}
