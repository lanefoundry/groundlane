import type { SearchFixture } from '#/lib/types'
import rawFixtures from '../../fixtures/search/stable/v2026Q3/fixtures.json'

/** Version bundled into the Worker; used when R2 has nothing better. */
export const SEARCH_FIXTURE_VERSION = 'v2026Q3'

export const SEARCH_FIXTURES: readonly SearchFixture[] =
  parseSearchFixtures(rawFixtures)

/** R2 layout from the design doc: fixtures/{track}/stable/v{YYYY}Q{N}/. */
export function searchFixtureKey(version: string): string {
  return `fixtures/search/stable/${version}/fixtures.json`
}

export function parseSearchFixtures(raw: unknown): SearchFixture[] {
  return Array.isArray(raw) ? raw.filter(isSearchFixture) : []
}

function isSearchFixture(value: unknown): value is SearchFixture {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { id?: unknown; query?: unknown }
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    typeof candidate.query === 'string' &&
    candidate.query.trim().length > 0
  )
}

/** The subset of an R2 bucket binding the loader needs. */
export interface FixtureBucket {
  get: (key: string) => Promise<{ text: () => Promise<string> } | null>
}

export interface LoadedFixtures {
  version: string
  fixtures: readonly SearchFixture[]
  source: 'r2' | 'bundled'
}

const CACHE_TTL_MS = 5 * 60_000
let cache:
  | { version: string; value: LoadedFixtures; expiresAt: number }
  | undefined

/**
 * Reads the fixture set for `version` from R2, caching it per isolate. Falls
 * back to the bundled copy only when it is the same version, so a match is
 * never labelled with a version whose queries it did not use.
 */
export async function loadSearchFixtures(
  bucket: FixtureBucket | undefined,
  version: string = SEARCH_FIXTURE_VERSION,
  now: number = Date.now(),
): Promise<LoadedFixtures> {
  if (cache && cache.version === version && cache.expiresAt > now)
    return cache.value

  let value: LoadedFixtures | undefined
  if (bucket) {
    try {
      const object = await bucket.get(searchFixtureKey(version))
      const fixtures = object
        ? parseSearchFixtures(JSON.parse(await object.text()))
        : []
      if (fixtures.length > 0) value = { version, fixtures, source: 'r2' }
    } catch {
      // Malformed or unreachable R2 object: fall through to the bundled copy.
    }
  }
  if (!value) {
    if (version !== SEARCH_FIXTURE_VERSION || SEARCH_FIXTURES.length === 0)
      throw new Error(`Search fixtures ${version} are not available`)
    value = { version, fixtures: SEARCH_FIXTURES, source: 'bundled' }
  }
  cache = { version, value, expiresAt: now + CACHE_TTL_MS }
  return value
}

/** Test hook: forget the per-isolate cache. */
export function resetFixtureCache(): void {
  cache = undefined
}

export function pickSearchFixture(
  fixtures: readonly SearchFixture[] = SEARCH_FIXTURES,
  random: () => number = Math.random,
): SearchFixture {
  if (fixtures.length === 0) throw new Error('No search fixtures available')
  const index = Math.min(
    fixtures.length - 1,
    Math.floor(random() * fixtures.length),
  )
  return fixtures[index] as SearchFixture
}
