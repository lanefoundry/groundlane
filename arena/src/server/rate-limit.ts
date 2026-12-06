export const HOUR_MS = 60 * 60 * 1000
export const DAY_MS = 24 * HOUR_MS

export interface MatchLimits {
  /** Matches one client may create per rolling hour. */
  perClientPerHour: number
  /** Matches all clients together may create per rolling 24 hours. */
  perDay: number
}

// Every match spends two provider requests against free-tier quotas, so the
// defaults are deliberately small. Operators raise them per deployment.
export const DEFAULT_MATCH_LIMITS: MatchLimits = {
  perClientPerHour: 20,
  perDay: 50,
}

export function parseMatchLimits(env: {
  ARENA_MATCHES_PER_CLIENT_PER_HOUR?: string
  ARENA_MATCHES_PER_DAY?: string
}): MatchLimits {
  return {
    perClientPerHour: parseLimit(
      env.ARENA_MATCHES_PER_CLIENT_PER_HOUR,
      DEFAULT_MATCH_LIMITS.perClientPerHour,
    ),
    perDay: parseLimit(env.ARENA_MATCHES_PER_DAY, DEFAULT_MATCH_LIMITS.perDay),
  }
}

// A malformed value falls back to the default rather than disabling the limit.
function parseLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return fallback
  return Number.parseInt(raw.trim(), 10)
}

/** Design: at most 20 votes per client per hour. */
export const DEFAULT_VOTES_PER_CLIENT_PER_HOUR = 20

export function parseVoteLimit(env: {
  ARENA_VOTES_PER_CLIENT_PER_HOUR?: string
}): number {
  return parseLimit(
    env.ARENA_VOTES_PER_CLIENT_PER_HOUR,
    DEFAULT_VOTES_PER_CLIENT_PER_HOUR,
  )
}

export type MatchLimitScope = 'client' | 'global'

/** Returns which limit blocks a new match, or undefined when it may proceed. */
export function exceededMatchLimit(
  counts: { byClientLastHour: number; totalLastDay: number },
  limits: MatchLimits,
): MatchLimitScope | undefined {
  if (counts.totalLastDay >= limits.perDay) return 'global'
  if (counts.byClientLastHour >= limits.perClientPerHour) return 'client'
  return undefined
}
