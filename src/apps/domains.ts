/**
 * Outside addresses an app may ask for, and whether a URL falls under one
 * (`docs/artifacts.md` §8.3).
 *
 * The host checks a manifest's domains before it keeps them
 * (`host/polyflow_agents_push/apps.py`). Everything is checked again here,
 * by the same rules, because the phone is the one that turns a domain into
 * a hole in the app's wall and must not take the host's word for what is
 * safe to open. Anything this file cannot read plainly is refused: a name
 * that needs interpreting is a name two parsers can disagree about.
 */

/** The most domains one app may ask for. */
export const MAX_APP_DOMAINS = 10

const MAX_DOMAIN_LENGTH = 253

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

// A real top-level name: letters, or a punycode one. This is what refuses
// every spelling of an IPv4 address (`127.0.0.1`, `2130706433`, `0x7f.1`),
// since each ends in a label of digits or hex.
const TOP_LEVEL = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/

// Names that mean this machine, this network, or nowhere public. A tailnet
// name is here because that is how the phone usually reaches its host.
const PRIVATE_SUFFIXES = [
  'localhost',
  'local',
  'localdomain',
  'internal',
  'intranet',
  'lan',
  'home',
  'corp',
  'private',
  'arpa',
  'test',
  'invalid',
  'example',
  'onion',
  'ts.net',
  'tailscale.net'
]

/** A bare hostname as this file accepts one: lowercase labels under a real top-level name. */
function isPublicHostname(host: string): boolean {
  if (!host || host.length > MAX_DOMAIN_LENGTH) return false

  const labels = host.split('.')

  if (labels.length < 2 || !labels.every(label => LABEL.test(label))) return false
  if (!TOP_LEVEL.test(labels[labels.length - 1]!)) return false

  return !PRIVATE_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
}

/**
 * One domain as it is stored and shown, or null when it is not one.
 *
 * A hostname, or `*.` and a hostname — nothing else. No scheme, port, path,
 * credentials or address, and nothing that is or could be this machine or
 * the network it is on. Lowercased; never repaired.
 */
export function cleanAppDomain(value: unknown): string | null {
  if (typeof value !== 'string') return null

  const domain = value.trim().toLowerCase()
  const host = domain.startsWith('*.') ? domain.slice(2) : domain

  return isPublicHostname(host) ? domain : null
}

/**
 * Whether a domain an app asked for takes in a given host.
 *
 * `api.example.com` is that one name. `*.example.com` is every name under
 * `example.com` and not `example.com` itself — the same meaning the
 * browser's own policy gives the pattern, so what is shown to the person
 * and what the web view enforces cannot drift apart. Compared label by
 * label from the right, so neither `evil-example.com` nor
 * `example.com.evil.net` is ever "under" `example.com`.
 */
export function domainCovers(domain: string, host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, '')

  if (!domain.startsWith('*.')) return name === domain

  const base = domain.slice(2)

  return name.length > base.length + 1 && name.endsWith(`.${base}`)
}

/** The host part of what a person typed to reach their server: `box.tail1234.ts.net:9119` → `box.tail1234.ts.net`. */
export function hostnameOf(address: string | null | undefined): string {
  const text = (address ?? '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  const authority = text.split(/[/?#]/)[0] ?? ''
  const host = authority.slice(authority.lastIndexOf('@') + 1)

  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1)

  return host.replace(/:\d*$/, '')
}

/**
 * The domains of a manifest that may be put in front of the person.
 *
 * Each cleaned, repeats dropped, capped — and any that would take in the
 * agent's own host left out. That last rule is the phone's alone: only it
 * knows what address the host is reached at, and a public name for the host
 * (a tunnel, a reverse proxy) passes every other test. An app that could
 * reach the host could call the agent's API without the bridge.
 */
export function requestableDomains(domains: unknown, serverAddress?: string | null): string[] {
  if (!Array.isArray(domains)) return []

  const serverHost = hostnameOf(serverAddress)
  const kept: string[] = []

  for (const value of domains) {
    const domain = cleanAppDomain(value)

    if (!domain || kept.includes(domain)) continue
    if (serverHost && domainCovers(domain, serverHost)) continue

    kept.push(domain)

    if (kept.length === MAX_APP_DOMAINS) break
  }

  return kept
}

/** A web address, taken apart strictly. */
export interface OutsideUrl {
  scheme: 'http' | 'https' | 'ws' | 'wss'
  /** Lowercase, a public hostname by this file's rules. */
  host: string
  /** Empty when the URL names none. */
  port: string
}

/**
 * Read a URL the way a wall should: one way, or not at all.
 *
 * Only `http(s)` and `ws(s)` to a public hostname. Refused outright, rather
 * than interpreted: credentials (`allowed.com@evil.com`), backslashes (which
 * a browser reads as slashes and a careless parser does not), control
 * characters and spaces, percent-escapes in the host, IP addresses in any
 * spelling, and everything that is not a web address at all — `data:`,
 * `blob:`, `javascript:`, `file:`, `about:`. A null here means "not an
 * outside address this app may be let near", whatever a browser might have
 * made of it.
 */
export function parseOutsideUrl(url: unknown): OutsideUrl | null {
  if (typeof url !== 'string' || url.length > 4096) return null
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(url)) return null

  const match = /^(https?|wss?):\/\/([^/?#]*)(?:[/?#]|$)/i.exec(url)

  if (!match) return null

  const authority = match[2]!

  if (authority.includes('@') || authority.includes('%')) return null

  const parts = /^([^:]*)(?::(\d{1,5}))?$/.exec(authority)

  if (!parts) return null

  const host = parts[1]!.toLowerCase().replace(/\.$/, '')

  if (!isPublicHostname(host)) return null

  return { scheme: match[1]!.toLowerCase() as OutsideUrl['scheme'], host, port: parts[2] ?? '' }
}

/**
 * Whether a URL is one the person's grants let this app reach.
 *
 * Encrypted schemes on the default port only, to a host one of the granted
 * domains covers. The policy the web view is given (`csp.ts`) says the same
 * thing in the browser's words; this is the phone's own reading, used where
 * the phone decides for itself.
 */
export function urlIsGranted(url: unknown, granted: readonly string[]): boolean {
  const parsed = parseOutsideUrl(url)

  if (!parsed) return false
  if (parsed.scheme !== 'https' && parsed.scheme !== 'wss') return false
  if (parsed.port !== '' && parsed.port !== '443') return false

  return granted.some(domain => cleanAppDomain(domain) === domain && domainCovers(domain, parsed.host))
}
