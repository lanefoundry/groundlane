import type { SearchFixture } from '#/lib/types'
import rawFixtures from '../../fixtures/search/stable/v2026Q3/fixtures.json'

export const SEARCH_FIXTURE_VERSION = 'v2026Q3'

export const SEARCH_FIXTURES: readonly SearchFixture[] = (
  rawFixtures as unknown[]
).filter(isSearchFixture)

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
