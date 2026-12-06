import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import {
  type FixtureBucket,
  loadSearchFixtures,
  resetFixtureCache,
  SEARCH_FIXTURE_VERSION,
  SEARCH_FIXTURES,
  searchFixtureKey,
} from '../src/server/fixtures'

function bucket(
  objects: Record<string, string>,
  calls: string[] = [],
): FixtureBucket {
  return {
    get: async (key) => {
      calls.push(key)
      const body = objects[key]
      return body === undefined ? null : { text: async () => body }
    },
  }
}

beforeEach(() => resetFixtureCache())

void test('reads the fixture set from R2 at the design-doc key', async () => {
  const calls: string[] = []
  const r2 = bucket(
    {
      [searchFixtureKey('v2026Q4')]: JSON.stringify([
        { id: 'q1', query: 'hello' },
        { id: '', query: 'x' },
      ]),
    },
    calls,
  )
  const loaded = await loadSearchFixtures(r2, 'v2026Q4')
  assert.deepEqual(calls, ['fixtures/search/stable/v2026Q4/fixtures.json'])
  assert.equal(loaded.source, 'r2')
  assert.equal(loaded.version, 'v2026Q4')
  assert.deepEqual(
    loaded.fixtures.map((f) => f.id),
    ['q1'],
  )
})

void test('caches per isolate and reloads after the TTL', async () => {
  const calls: string[] = []
  const r2 = bucket(
    { [searchFixtureKey('v1')]: JSON.stringify([{ id: 'q1', query: 'a' }]) },
    calls,
  )
  await loadSearchFixtures(r2, 'v1', 0)
  await loadSearchFixtures(r2, 'v1', 60_000)
  assert.equal(calls.length, 1)
  await loadSearchFixtures(r2, 'v1', 10 * 60_000)
  assert.equal(calls.length, 2)
})

void test('falls back to the bundled copy only for the bundled version', async () => {
  const empty = bucket({})
  const loaded = await loadSearchFixtures(empty, SEARCH_FIXTURE_VERSION)
  assert.equal(loaded.source, 'bundled')
  assert.equal(loaded.fixtures, SEARCH_FIXTURES)
  resetFixtureCache()
  await assert.rejects(loadSearchFixtures(empty, 'v2099Q1'), /not available/)
})

void test('malformed R2 content falls back instead of failing the match', async () => {
  const broken = bucket({
    [searchFixtureKey(SEARCH_FIXTURE_VERSION)]: '{not json',
  })
  const loaded = await loadSearchFixtures(broken, SEARCH_FIXTURE_VERSION)
  assert.equal(loaded.source, 'bundled')
  resetFixtureCache()
  const noBinding = await loadSearchFixtures(undefined)
  assert.equal(noBinding.source, 'bundled')
})
