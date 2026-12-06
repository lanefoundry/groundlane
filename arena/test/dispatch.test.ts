import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createGroundlaneSearch,
  evaluateMatch,
  parseEligibleProviders,
  parseToolEnvelope,
} from '../src/server/dispatch'
import {
  pickSearchFixture,
  SEARCH_FIXTURE_VERSION,
  SEARCH_FIXTURES,
} from '../src/server/fixtures'

const ENDPOINT = 'https://groundlane.example/mcp'
const TOKEN = 'arena-test-token'

function rpcResult(structuredContent: unknown): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [], structuredContent },
  })
}

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const okEnvelope = {
  ok: true,
  data: {
    results: [
      {
        title: 'Limits',
        url: 'https://www.example.com/limits',
        snippet: 'A <strong>limit</strong>.',
      },
    ],
    durationMs: 612.4,
  },
}

void test('search pins the provider and sends the bearer token', async () => {
  const calls: { url: string; init: RequestInit }[] = []
  const search = createGroundlaneSearch({
    endpoint: ENDPOINT,
    authToken: TOKEN,
    fetch: async (url, init) => {
      calls.push({ url, init })
      return jsonResponse(rpcResult(okEnvelope))
    },
  })

  const outcome = await search('brave', 'worker size limit')

  assert.deepEqual(outcome, {
    ok: true,
    items: okEnvelope.data.results,
    latencyMs: 612,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, ENDPOINT)
  const headers = calls[0]?.init.headers as Record<string, string>
  assert.equal(headers.authorization, `Bearer ${TOKEN}`)
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'web_search',
      arguments: {
        query: 'worker size limit',
        provider: 'brave',
        maxResults: 5,
      },
    },
  })
})

void test('search falls back to measured latency without durationMs', async () => {
  let clock = 1_000
  const search = createGroundlaneSearch({
    endpoint: ENDPOINT,
    authToken: TOKEN,
    now: () => clock,
    fetch: async () => {
      clock += 250
      return jsonResponse(rpcResult({ ok: true, data: { results: [{}] } }))
    },
  })
  const outcome = await search('exa', 'q')
  assert.equal(outcome.ok && outcome.latencyMs, 250)
})

void test('search reports provider errors from the Groundlane envelope', async () => {
  const search = createGroundlaneSearch({
    endpoint: ENDPOINT,
    authToken: TOKEN,
    fetch: async () =>
      jsonResponse(
        rpcResult({
          ok: false,
          error: {
            code: 'RATE_LIMITED',
            message: 'Search provider rate limit reached',
          },
        }),
      ),
  })
  const outcome = await search('serpapi', 'q')
  assert.equal(outcome.ok, false)
  assert.equal(!outcome.ok && outcome.errorCode, 'RATE_LIMITED')
  assert.equal(
    !outcome.ok && outcome.errorMessage,
    'Search provider rate limit reached',
  )
})

void test('search never rejects: HTTP, network, timeout, and malformed replies become failures', async () => {
  const cases: [string, () => Promise<Response>][] = [
    ['HTTP_401', async () => jsonResponse('{}', 401)],
    ['MALFORMED_RESPONSE', async () => jsonResponse('not json')],
    ['MALFORMED_RESPONSE', async () => jsonResponse(rpcResult({ ok: true }))],
    [
      'NETWORK_ERROR',
      async () => {
        throw new TypeError(`fetch failed for token ${TOKEN}`)
      },
    ],
    [
      'TIMEOUT',
      async () => {
        throw new DOMException('timed out', 'TimeoutError')
      },
    ],
    [
      'MCP_ERROR',
      async () =>
        jsonResponse(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32602, message: 'Invalid params' },
          }),
        ),
    ],
  ]
  for (const [expected, fetchImpl] of cases) {
    const search = createGroundlaneSearch({
      endpoint: ENDPOINT,
      authToken: TOKEN,
      fetch: fetchImpl,
    })
    const outcome = await search('tavily', 'q')
    assert.equal(outcome.ok, false, expected)
    assert.equal(!outcome.ok && outcome.errorCode, expected)
    assert.equal(JSON.stringify(outcome).includes(TOKEN), false, expected)
  }
})

void test('parseToolEnvelope reads the final JSON-RPC message from an SSE body', () => {
  const body = [
    'event: message',
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
    '',
    'event: message',
    `data: ${rpcResult(okEnvelope)}`,
    '',
  ].join('\n')
  const envelope = parseToolEnvelope(body, 'text/event-stream; charset=utf-8')
  assert.deepEqual(envelope, {
    ok: true,
    results: okEnvelope.data.results,
    durationMs: 612,
  })
})

void test('evaluateMatch normalizes both sides when both providers succeed', () => {
  const evaluation = evaluateMatch(
    {
      providerId: 'brave',
      outcome: { ok: true, items: okEnvelope.data.results, latencyMs: 10 },
    },
    {
      providerId: 'exa',
      outcome: {
        ok: true,
        items: [{ title: 'B', url: 'https://b.example/x', snippet: 'b' }],
        latencyMs: 20,
      },
    },
  )
  assert.deepEqual(evaluation, {
    status: 'pending',
    resultA: [{ title: 'Limits', snippet: 'A limit.', domain: 'example.com' }],
    resultB: [{ title: 'B', snippet: 'b', domain: 'b.example' }],
  })
})

void test('evaluateMatch is invalid when a provider fails or returns nothing', () => {
  const evaluation = evaluateMatch(
    {
      providerId: 'serpapi',
      outcome: {
        ok: false,
        errorCode: 'RATE_LIMITED',
        errorMessage: 'limit',
        latencyMs: 5,
      },
    },
    { providerId: 'exa', outcome: { ok: true, items: [], latencyMs: 20 } },
  )
  assert.deepEqual(evaluation, {
    status: 'invalid',
    failures: [
      {
        providerId: 'serpapi',
        errorCode: 'RATE_LIMITED',
        errorMessage: 'limit',
      },
      {
        providerId: 'exa',
        errorCode: 'EMPTY_RESULTS',
        errorMessage: 'Provider returned no results',
      },
    ],
  })
})

void test('parseEligibleProviders trims, lowercases, and ignores empty input', () => {
  assert.equal(parseEligibleProviders(undefined), undefined)
  assert.equal(parseEligibleProviders(' , '), undefined)
  assert.deepEqual(
    [...(parseEligibleProviders(' Tavily, exa ,,brave') ?? [])],
    ['tavily', 'exa', 'brave'],
  )
})

void test('fixtures load from the versioned corpus and pick within bounds', () => {
  assert.equal(SEARCH_FIXTURE_VERSION, 'v2026Q3')
  assert.equal(SEARCH_FIXTURES.length, 20)
  assert.equal(pickSearchFixture(SEARCH_FIXTURES, () => 0).id, 's01')
  const last = SEARCH_FIXTURES[SEARCH_FIXTURES.length - 1]
  assert.equal(pickSearchFixture(SEARCH_FIXTURES, () => 0.999999).id, last?.id)
  assert.equal(pickSearchFixture(SEARCH_FIXTURES, () => 1).id, last?.id)
  assert.throws(() => pickSearchFixture([]), /No search fixtures/)
})
