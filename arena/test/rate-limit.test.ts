import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_MATCH_LIMITS,
  exceededMatchLimit,
  parseMatchLimits,
  parseVoteLimit,
} from '../src/server/rate-limit'

void test('parseVoteLimit defaults to the design limit of 20 per hour', () => {
  assert.equal(parseVoteLimit({}), 20)
  assert.equal(parseVoteLimit({ ARENA_VOTES_PER_CLIENT_PER_HOUR: '3' }), 3)
  assert.equal(parseVoteLimit({ ARENA_VOTES_PER_CLIENT_PER_HOUR: 'none' }), 20)
})

void test('parseMatchLimits uses defaults and accepts non-negative integers', () => {
  assert.deepEqual(parseMatchLimits({}), DEFAULT_MATCH_LIMITS)
  assert.deepEqual(
    parseMatchLimits({
      ARENA_MATCHES_PER_CLIENT_PER_HOUR: ' 5 ',
      ARENA_MATCHES_PER_DAY: '0',
    }),
    { perClientPerHour: 5, perDay: 0 },
  )
})

void test('parseMatchLimits never disables a limit on malformed input', () => {
  for (const raw of ['', 'abc', '-1', '1.5', 'Infinity', '10x']) {
    assert.deepEqual(
      parseMatchLimits({
        ARENA_MATCHES_PER_CLIENT_PER_HOUR: raw,
        ARENA_MATCHES_PER_DAY: raw,
      }),
      DEFAULT_MATCH_LIMITS,
      raw,
    )
  }
})

void test('exceededMatchLimit blocks at the limit and reports the scope', () => {
  const limits = { perClientPerHour: 2, perDay: 5 }
  assert.equal(
    exceededMatchLimit({ byClientLastHour: 1, totalLastDay: 4 }, limits),
    undefined,
  )
  assert.equal(
    exceededMatchLimit({ byClientLastHour: 2, totalLastDay: 4 }, limits),
    'client',
  )
  assert.equal(
    exceededMatchLimit({ byClientLastHour: 0, totalLastDay: 5 }, limits),
    'global',
  )
  // The global cap wins: retrying later as the same client will not help.
  assert.equal(
    exceededMatchLimit({ byClientLastHour: 2, totalLastDay: 5 }, limits),
    'global',
  )
  assert.equal(
    exceededMatchLimit(
      { byClientLastHour: 0, totalLastDay: 0 },
      { perClientPerHour: 1, perDay: 0 },
    ),
    'global',
  )
})
