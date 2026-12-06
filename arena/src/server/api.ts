import { createServerFn } from '@tanstack/react-start'
import { getRequestHeader } from '@tanstack/react-start/server'
import { calculateEloChange } from '#/lib/elo'
import type {
  CreateMatchResponse,
  LeaderboardResponse,
  MatchRow,
  ProviderInfo,
  ProviderRow,
  SubmitVoteResponse,
  Track,
  VoteChoice,
} from '#/lib/types'
import { generateId, voterHash } from './crypto'
import {
  createGroundlaneSearch,
  evaluateMatch,
  type ProviderSearch,
  parseEligibleProviders,
} from './dispatch'
import {
  type FixtureBucket,
  loadSearchFixtures,
  pickSearchFixture,
  SEARCH_FIXTURE_VERSION,
} from './fixtures'
import { selectPair } from './pairing'
import {
  DAY_MS,
  exceededMatchLimit,
  HOUR_MS,
  parseMatchLimits,
  parseVoteLimit,
} from './rate-limit'
import { normalizeClientIp, SUBNET_FLAG_WINDOW_MS, subnetKey } from './subnet'

interface D1Env {
  DB: {
    prepare: (sql: string) => {
      bind: (...values: unknown[]) => {
        all: <T>() => Promise<{ results: T[] }>
        first: <T>() => Promise<T | null>
        run: () => Promise<unknown>
      }
      all: <T>() => Promise<{ results: T[] }>
      first: <T>() => Promise<T | null>
      run: () => Promise<unknown>
    }
    batch: (stmts: unknown[]) => Promise<unknown>
  }
}

interface ArenaEnv extends D1Env {
  /** Service Binding to the Groundlane Worker (production). */
  GROUNDLANE?: {
    fetch: (input: string, init: RequestInit) => Promise<Response>
  }
  /** Groundlane MCP endpoint over HTTP; takes precedence over the binding. */
  GROUNDLANE_MCP_URL?: string
  GROUNDLANE_AUTH_TOKEN?: string
  /** Optional comma-separated allowlist of provider ids to pair. */
  ARENA_ELIGIBLE_PROVIDERS?: string
  ARENA_MATCHES_PER_CLIENT_PER_HOUR?: string
  ARENA_MATCHES_PER_DAY?: string
  ARENA_VOTES_PER_CLIENT_PER_HOUR?: string
  /** R2 bucket holding fixtures/{track}/stable/{version}/fixtures.json. */
  FIXTURES?: FixtureBucket
  /** Fixture version to serve; defaults to the bundled version. */
  ARENA_FIXTURE_VERSION?: string
}

async function getEnv(): Promise<ArenaEnv> {
  // @ts-expect-error cloudflare:workers module available at runtime
  const mod: Record<string, unknown> = await import('cloudflare:workers')
  const env = mod.env as ArenaEnv | undefined
  if (!env?.DB) throw new Error('D1 database not configured')
  return env
}

async function getDb(): Promise<D1Env['DB']> {
  return (await getEnv()).DB
}

/**
 * Identifies the caller by the address Cloudflare observed, never by anything
 * the browser sends in the request body, as a daily-salted hash.
 */
function clientIp(): string {
  return normalizeClientIp(getRequestHeader('cf-connecting-ip') ?? 'unknown')
}

async function clientHash(): Promise<string> {
  return voterHash(clientIp())
}

/** Daily-salted hash of the caller's /24 (IPv4) or /48 (IPv6) network. */
async function clientSubnetHash(): Promise<string> {
  return voterHash(subnetKey(clientIp()))
}

// The hostname is only a placeholder when calling through a Service Binding.
const SERVICE_BINDING_MCP_URL = 'https://groundlane.internal/mcp'

function groundlaneSearchFromEnv(env: ArenaEnv): ProviderSearch {
  const authToken = env.GROUNDLANE_AUTH_TOKEN?.trim()
  if (!authToken) throw new Error('GROUNDLANE_AUTH_TOKEN is not configured')
  // An explicit URL wins so local dev can target any deployment over HTTP.
  const url = env.GROUNDLANE_MCP_URL?.trim()
  if (url) {
    return createGroundlaneSearch({
      endpoint: url,
      authToken,
      fetch: (input, init) => fetch(input, init),
    })
  }
  const binding = env.GROUNDLANE
  if (!binding) throw new Error('GROUNDLANE_MCP_URL is not configured')
  return createGroundlaneSearch({
    endpoint: SERVICE_BINDING_MCP_URL,
    authToken,
    fetch: (input, init) => binding.fetch(input, init),
  })
}

// --- POST /api/match/new ---

export const createMatch = createServerFn()
  .validator((data: { track: string }) => {
    if (!['search', 'extraction', 'document'].includes(data.track))
      throw new Error('Invalid track')
    return { track: data.track as Track }
  })
  .handler(async ({ data }): Promise<CreateMatchResponse> => {
    const env = await getEnv()
    const db = env.DB
    const { track } = data
    if (track !== 'search')
      throw new Error('Only the search track is available')
    const search = groundlaneSearchFromEnv(env)

    // Checked before dispatch: every match spends two provider requests.
    // Count-then-insert is not atomic, so concurrent requests can overshoot
    // slightly; this is a spend guardrail, not an exact quota.
    const startedAt = Date.now()
    const creatorHash = await clientHash()
    const usage = await db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM matches WHERE creator_hash = ? AND created_at > ?) AS by_client,
           (SELECT COUNT(*) FROM matches WHERE created_at > ?) AS total`,
      )
      .bind(creatorHash, startedAt - HOUR_MS, startedAt - DAY_MS)
      .first<{ by_client: number; total: number }>()
    const limitScope = exceededMatchLimit(
      {
        byClientLastHour: usage?.by_client ?? 0,
        totalLastDay: usage?.total ?? 0,
      },
      parseMatchLimits(env),
    )
    if (limitScope) return { status: 'rate_limited', scope: limitScope }

    const { results: providers } = await db
      .prepare('SELECT * FROM providers WHERE opted_out = 0')
      .all<ProviderRow>()
    const allowed = parseEligibleProviders(env.ARENA_ELIGIBLE_PROVIDERS)
    const candidates = allowed
      ? providers.filter((p) => allowed.has(p.id))
      : providers

    const pair = selectPair(candidates, track)
    if (!pair) throw new Error('Not enough eligible providers')

    // "A" and "B" below are the sides as displayed to the voter.
    const sideA = pair.positionSwap ? pair.providerB : pair.providerA
    const sideB = pair.positionSwap ? pair.providerA : pair.providerB

    const fixtureSet = await loadSearchFixtures(
      env.FIXTURES,
      env.ARENA_FIXTURE_VERSION?.trim() || SEARCH_FIXTURE_VERSION,
    )
    const fixture = pickSearchFixture(fixtureSet.fixtures)
    const [outcomeA, outcomeB] = await Promise.all([
      search(sideA.id, fixture.query),
      search(sideB.id, fixture.query),
    ])
    const evaluation = evaluateMatch(
      { providerId: sideA.id, outcome: outcomeA },
      { providerId: sideB.id, outcome: outcomeB },
    )

    const matchId = generateId()
    const createdAt = Date.now()
    const resultA = evaluation.status === 'pending' ? evaluation.resultA : []
    const resultB = evaluation.status === 'pending' ? evaluation.resultB : []

    const statements: unknown[] = [
      db
        .prepare(
          `INSERT INTO matches (id, track, query_id, fixture_version, provider_a, provider_b, position_swap, result_a, result_b, status, latency_a_ms, latency_b_ms, created_at, creator_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          matchId,
          track,
          fixture.id,
          fixtureSet.version,
          sideA.id,
          sideB.id,
          pair.positionSwap ? 1 : 0,
          JSON.stringify(resultA),
          JSON.stringify(resultB),
          evaluation.status,
          outcomeA.latencyMs,
          outcomeB.latencyMs,
          createdAt,
          creatorHash,
        ),
    ]
    if (evaluation.status === 'invalid') {
      for (const failure of evaluation.failures) {
        statements.push(
          db
            .prepare(
              `INSERT INTO match_failures (id, match_id, provider_id, error_code, error_message, failed_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              generateId(),
              matchId,
              failure.providerId,
              failure.errorCode,
              failure.errorMessage,
              createdAt,
            ),
        )
      }
    }
    await db.batch(statements)

    return {
      matchId,
      track,
      status: evaluation.status,
      queryId: fixture.id,
      queryText: fixture.query,
      resultA,
      resultB,
      createdAt,
    }
  })

// --- POST /api/match/:id/vote ---

export const submitVote = createServerFn()
  .validator((data: { matchId: string; winner: string }) => {
    if (!data.matchId || !['a', 'b', 'tie', 'both_bad'].includes(data.winner))
      throw new Error('Invalid vote')
    return {
      matchId: data.matchId,
      winner: data.winner as VoteChoice,
    }
  })
  .handler(async ({ data }): Promise<SubmitVoteResponse> => {
    const env = await getEnv()
    const db = env.DB
    const { matchId, winner } = data

    const match = await db
      .prepare('SELECT * FROM matches WHERE id = ?')
      .bind(matchId)
      .first<MatchRow>()
    if (!match) throw new Error('Match not found')
    if (match.status === 'voted') throw new Error('Already voted')
    if (match.status === 'invalid') throw new Error('Invalid match')

    const hash = await clientHash()

    const recent = await db
      .prepare(
        'SELECT COUNT(*) AS count FROM votes WHERE voter_hash = ? AND voted_at > ?',
      )
      .bind(hash, Date.now() - HOUR_MS)
      .first<{ count: number }>()
    if ((recent?.count ?? 0) >= parseVoteLimit(env))
      return { status: 'rate_limited' }

    const existing = await db
      .prepare('SELECT id FROM votes WHERE match_id = ? AND voter_hash = ?')
      .bind(matchId, hash)
      .first<{ id: string }>()
    if (existing) throw new Error('Already voted on this match')

    const providerA = await db
      .prepare('SELECT * FROM providers WHERE id = ?')
      .bind(match.provider_a)
      .first<ProviderRow>()
    const providerB = await db
      .prepare('SELECT * FROM providers WHERE id = ?')
      .bind(match.provider_b)
      .first<ProviderRow>()
    if (!providerA || !providerB) throw new Error('Provider not found')

    const track = match.track
    const eloA = eloForTrack(providerA, track)
    const eloB = eloForTrack(providerB, track)
    const votesA = votesForTrack(providerA, track)
    const votesB = votesForTrack(providerB, track)

    const voteId = generateId()
    const now = Date.now()

    // Votes from the same network within a few seconds of each other look
    // like coordinated voting: record them, but hold back the rating change
    // until someone reviews them.
    const subnetHash = await clientSubnetHash()
    const { results: neighbours } = await db
      .prepare(
        'SELECT id FROM votes WHERE subnet_hash = ? AND voted_at > ? AND voted_at <= ?',
      )
      .bind(subnetHash, now - SUBNET_FLAG_WINDOW_MS, now)
      .all<{ id: string }>()
    const flagged = neighbours.length > 0

    const eloChange = flagged
      ? null
      : calculateEloChange(eloA, eloB, winner, votesA, votesB)

    const stmts = [
      db
        .prepare(
          'INSERT INTO votes (id, match_id, winner, voter_hash, voted_at, subnet_hash, flagged, elo_applied) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          voteId,
          matchId,
          winner,
          hash,
          now,
          subnetHash,
          flagged ? 1 : 0,
          eloChange ? 1 : 0,
        ),
      db
        .prepare("UPDATE matches SET status = 'voted' WHERE id = ?")
        .bind(matchId),
    ]

    for (const neighbour of neighbours) {
      stmts.push(
        db
          .prepare('UPDATE votes SET flagged = 1 WHERE id = ?')
          .bind(neighbour.id),
      )
    }

    if (eloChange) {
      stmts.push(
        db
          .prepare(
            `UPDATE providers SET elo_${track} = elo_${track} + ?, votes_${track} = votes_${track} + 1 WHERE id = ?`,
          )
          .bind(eloChange.deltaA, match.provider_a),
        db
          .prepare(
            `UPDATE providers SET elo_${track} = elo_${track} + ?, votes_${track} = votes_${track} + 1 WHERE id = ?`,
          )
          .bind(eloChange.deltaB, match.provider_b),
      )
    }

    await db.batch(stmts)

    return {
      matchId,
      winner,
      providerA: providerA.display_name,
      providerB: providerB.display_name,
      latencyA_ms: match.latency_a_ms,
      latencyB_ms: match.latency_b_ms,
      estimatedCostA_usd: providerA.estimated_cost_per_call_usd,
      estimatedCostB_usd: providerB.estimated_cost_per_call_usd,
      eloChange: eloChange
        ? { a: eloChange.deltaA, b: eloChange.deltaB }
        : null,
      underReview: flagged,
    }
  })

// --- GET /api/leaderboard ---

export const getLeaderboard = createServerFn()
  .validator((data: { track?: string }) => {
    const track = data.track ?? 'search'
    if (!['search', 'extraction', 'document'].includes(track))
      throw new Error('Invalid track')
    return { track: track as Track }
  })
  .handler(async ({ data }): Promise<LeaderboardResponse> => {
    const db = await getDb()
    const { track } = data

    const { results: providers } = await db
      .prepare('SELECT * FROM providers WHERE opted_out = 0')
      .all<ProviderRow>()

    const sorted = [...providers].sort(
      (a, b) => eloForTrack(b, track) - eloForTrack(a, track),
    )

    return {
      track,
      fixtureVersion: SEARCH_FIXTURE_VERSION,
      providers: sorted.map((p) => ({
        id: p.id,
        displayName: p.display_name,
        elo: eloForTrack(p, track),
        votes: votesForTrack(p, track),
        provisional: votesForTrack(p, track) < 300,
        scoreF1: null,
        latencyP50_ms: null,
        latencyP95_ms: null,
        costPerCall_usd: p.estimated_cost_per_call_usd,
        pricingModel: p.pricing_model,
        sparkline7d: [],
      })),
      updatedAt: Date.now(),
    }
  })

// --- GET /api/providers ---

export const getProviders = createServerFn().handler(
  async (): Promise<{ providers: ProviderInfo[] }> => {
    const db = await getDb()
    const { results: providers } = await db
      .prepare('SELECT * FROM providers')
      .all<ProviderRow>()

    return {
      providers: providers.map(
        (p): ProviderInfo => ({
          id: p.id,
          displayName: p.display_name,
          tracks: ['search'] as Track[],
          eligible: !p.opted_out,
          optedOut: p.opted_out === 1,
          pricingModel: p.pricing_model,
          estimatedCostPerCall_usd: p.estimated_cost_per_call_usd,
        }),
      ),
    }
  },
)

// --- Helpers ---

function eloForTrack(p: ProviderRow, track: Track): number {
  return p[`elo_${track}` as keyof ProviderRow] as number
}

function votesForTrack(p: ProviderRow, track: Track): number {
  return p[`votes_${track}` as keyof ProviderRow] as number
}
