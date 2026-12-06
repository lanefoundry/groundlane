/**
 * Votes from the same network within this window of each other are flagged
 * for review instead of moving ratings (design doc: "same /24 within 5s").
 */
export const SUBNET_FLAG_WINDOW_MS = 5_000

/**
 * Reduces a client address to the network it most likely shares with
 * neighbours: the /24 for IPv4 and the /48 for IPv6 (a typical single-site
 * allocation). Anything unparseable maps to itself so it never collides with a
 * real network.
 */
export function subnetKey(ip: string): string {
  const value = ip.trim()
  const v4 = value.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  const octets = v4?.slice(1).map(Number)
  if (octets?.every((part) => part <= 255)) {
    return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`
  }
  const hextets = expandIpv6(value)
  if (hextets) return `${hextets.slice(0, 3).join(':')}::/48`
  return `raw:${value}`
}

function expandIpv6(value: string): string[] | undefined {
  if (!value.includes(':')) return undefined
  const mapped = value.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i)
  if (mapped) return undefined
  const halves = value.toLowerCase().split('::')
  if (halves.length > 2) return undefined
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined
  const parts = [...head, ...Array(missing).fill('0'), ...tail]
  if (!parts.every((part) => /^[0-9a-f]{1,4}$/.test(part))) return undefined
  return parts.map((part) => part.replace(/^0+(?=.)/, ''))
}

/** Maps an IPv4-mapped IPv6 address (::ffff:a.b.c.d) to its IPv4 form. */
export function normalizeClientIp(ip: string): string {
  const mapped = ip.trim().match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i)
  return mapped ? (mapped[1] as string) : ip.trim()
}
