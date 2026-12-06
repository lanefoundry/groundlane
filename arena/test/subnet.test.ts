import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeClientIp, subnetKey } from '../src/server/subnet'

void test('IPv4 addresses in the same /24 share a key', () => {
  assert.equal(subnetKey('203.0.113.7'), '203.0.113.0/24')
  assert.equal(subnetKey('203.0.113.250'), '203.0.113.0/24')
  assert.notEqual(subnetKey('203.0.114.7'), subnetKey('203.0.113.7'))
})

void test('IPv6 addresses in the same /48 share a key, in any notation', () => {
  const a = subnetKey('2001:db8:abcd:1::1')
  assert.equal(a, '2001:db8:abcd::/48')
  assert.equal(subnetKey('2001:0db8:abcd:ffff:0:0:0:9'), a)
  assert.notEqual(subnetKey('2001:db8:abce::1'), a)
  assert.equal(subnetKey('::1'), '0:0:0::/48')
})

void test('unparseable values never collide with a real network', () => {
  assert.equal(subnetKey('unknown'), 'raw:unknown')
  assert.equal(subnetKey('999.1.1.1'), 'raw:999.1.1.1')
  assert.equal(subnetKey('1:2:3:4:5:6:7:8:9'), 'raw:1:2:3:4:5:6:7:8:9')
})

void test('IPv4-mapped IPv6 is treated as IPv4', () => {
  assert.equal(normalizeClientIp('::ffff:198.51.100.4'), '198.51.100.4')
  assert.equal(
    subnetKey(normalizeClientIp('::ffff:198.51.100.4')),
    '198.51.100.0/24',
  )
  assert.equal(normalizeClientIp(' 2001:db8::1 '), '2001:db8::1')
})
