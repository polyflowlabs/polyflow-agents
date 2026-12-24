/**
 * Which outside addresses an app may ask for, and which URLs a grant covers
 * (`docs/artifacts.md` §8.3). The inputs are a hostile page's and a steered
 * agent's, so most of what is here is what must *not* get through.
 */

import { describe, expect, it } from '@jest/globals'

import { cleanAppDomain, domainCovers, hostnameOf, MAX_APP_DOMAINS, parseOutsideUrl, requestableDomains, urlIsGranted } from '@/apps/domains'

describe('a domain an app asks for', () => {
  it('is a hostname, lowercased, with an optional leading wildcard', () => {
    expect(cleanAppDomain('api.example.com')).toBe('api.example.com')
    expect(cleanAppDomain('  API.Example.COM ')).toBe('api.example.com')
    expect(cleanAppDomain('*.Example.com')).toBe('*.example.com')
    expect(cleanAppDomain('xn--bcher-kva.de')).toBe('xn--bcher-kva.de')
  })

  it.each([
    ['a scheme', 'https://api.example.com'],
    ['a path', 'api.example.com/v1'],
    ['a port', 'api.example.com:8443'],
    ['credentials', 'user@api.example.com'],
    ['a query', 'api.example.com?x=1'],
    ['a space', 'api.example.com evil.com'],
    ['a line break inside', 'api.exam\nple.com'],
    ['a quote', "api.example.com'"],
    ['a semicolon', 'api.example.com;script-src'],
    ['a bare wildcard', '*'],
    ['a wildcard in the middle', 'api.*.example.com'],
    ['two wildcards', '*.*.example.com'],
    ['a wildcard over a whole ending', '*.com'],
    ['one label', 'intranet'],
    ['an empty label', 'api..example.com'],
    ['a leading dot', '.example.com'],
    ['an underscore', 'api_x.example.com'],
    ['letters outside ASCII', 'bücher.de'],
    ['an IPv4 address', '192.168.1.10'],
    ['a public IPv4 address', '8.8.8.8'],
    ['an IPv4 address in hex', '0x7f.0.0.1'],
    ['an all-number name', '2130706433.1'],
    ['an IPv6 address', '[::1]'],
    ['an IPv6 address unbracketed', '::1'],
    ['this machine', 'localhost'],
    ['a name under localhost', 'app.localhost'],
    ['a name on the local network', 'printer.local'],
    ['a home network name', 'nas.home.arpa'],
    ['a name inside a company', 'wiki.corp'],
    ['a tailnet name', 'box.tail1234.ts.net'],
    ['a wildcard over a tailnet', '*.ts.net'],
    ['a hidden service', 'abc.onion'],
    ['nothing', ''],
    ['a number', 42],
    ['an object', { toString: () => 'api.example.com' }]
  ])('refuses %s', (_what, value) => {
    expect(cleanAppDomain(value)).toBeNull()
  })

  it('is refused rather than repaired when it is too long', () => {
    expect(cleanAppDomain(`${'a'.repeat(64)}.example.com`)).toBeNull()
    expect(cleanAppDomain(`${Array(60).fill('abcd').join('.')}.com`)).toBeNull()
  })
})

describe('what a domain covers', () => {
  it('is exactly its own name when it has no wildcard', () => {
    expect(domainCovers('allowed.com', 'allowed.com')).toBe(true)
    expect(domainCovers('allowed.com', 'ALLOWED.com.')).toBe(true)
    expect(domainCovers('allowed.com', 'api.allowed.com')).toBe(false)
    expect(domainCovers('allowed.com', 'evil.com.allowed.com')).toBe(false)
    expect(domainCovers('allowed.com', 'allowed.com.evil.com')).toBe(false)
    expect(domainCovers('allowed.com', 'notallowed.com')).toBe(false)
    expect(domainCovers('allowed.com', 'allowed.co')).toBe(false)
  })

  it('is every name under it, and not the name itself, when it has one', () => {
    expect(domainCovers('*.allowed.com', 'api.allowed.com')).toBe(true)
    expect(domainCovers('*.allowed.com', 'a.b.allowed.com')).toBe(true)
    expect(domainCovers('*.allowed.com', 'allowed.com')).toBe(false)
    expect(domainCovers('*.allowed.com', 'evilallowed.com')).toBe(false)
    expect(domainCovers('*.allowed.com', 'allowed.com.evil.com')).toBe(false)
    expect(domainCovers('*.allowed.com', '.allowed.com')).toBe(false)
  })
})

describe('the domains put to the person', () => {
  it('are the clean ones, once each, in the order asked', () => {
    expect(requestableDomains(['API.example.com', 'https://bad.example', 'api.example.com', '*.cdn.example.org', 7, null])).toEqual([
      'api.example.com',
      '*.cdn.example.org'
    ])
  })

  it('are capped', () => {
    const many = Array.from({ length: 40 }, (_, index) => `h${index}.example.com`)

    expect(requestableDomains(many)).toHaveLength(MAX_APP_DOMAINS)
  })

  it('never include the agent\'s own host, by name or by a wildcard over it', () => {
    const domains = ['hermes.mydomain.net', '*.mydomain.net', 'api.other.org']

    expect(requestableDomains(domains, 'hermes.mydomain.net:9119')).toEqual(['api.other.org'])
    expect(requestableDomains(domains, 'https://Hermes.MyDomain.net/')).toEqual(['api.other.org'])
    expect(requestableDomains(domains, 'user@hermes.mydomain.net:443')).toEqual(['api.other.org'])
    // A different host under the same name is not the agent's, and stays.
    expect(requestableDomains(['www.mydomain.net'], 'hermes.mydomain.net')).toEqual(['www.mydomain.net'])
  })

  it('are none at all for anything that is not a list', () => {
    expect(requestableDomains('api.example.com')).toEqual([])
    expect(requestableDomains(undefined)).toEqual([])
    expect(requestableDomains({ 0: 'api.example.com', length: 1 })).toEqual([])
  })

  it('reads the host out of what a person typed for their server', () => {
    expect(hostnameOf('box.tail1234.ts.net:9119')).toBe('box.tail1234.ts.net')
    expect(hostnameOf('http://192.168.1.5:9119/path')).toBe('192.168.1.5')
    expect(hostnameOf('[fd7a::1]:9119')).toBe('[fd7a::1]')
    expect(hostnameOf('')).toBe('')
    expect(hostnameOf(null)).toBe('')
  })
})

describe('a URL against the grants', () => {
  const granted = ['allowed.com', '*.wild.org']

  it('is covered on a granted host over an encrypted scheme', () => {
    expect(urlIsGranted('https://allowed.com/', granted)).toBe(true)
    expect(urlIsGranted('https://allowed.com', granted)).toBe(true)
    expect(urlIsGranted('HTTPS://ALLOWED.COM/path?q=1#top', granted)).toBe(true)
    expect(urlIsGranted('https://allowed.com:443/x', granted)).toBe(true)
    expect(urlIsGranted('wss://allowed.com/socket', granted)).toBe(true)
    expect(urlIsGranted('https://a.wild.org/x', granted)).toBe(true)
    expect(urlIsGranted('https://allowed.com./x', granted)).toBe(true)
  })

  it.each([
    ['a host that only ends with the granted name', 'https://evil.com.allowed.com/'],
    ['a host that only starts with the granted name', 'https://allowed.com.evil.com/'],
    ['the granted name as a username', 'https://allowed.com@evil.com/'],
    ['the granted name as a username and password', 'https://allowed.com:443@evil.com/'],
    ['the granted name with a username in front', 'https://user@allowed.com/'],
    ['the granted name in the path', 'https://evil.com/allowed.com'],
    ['the granted name in the query', 'https://evil.com/?allowed.com'],
    ['the granted name after a backslash', 'https://evil.com\\@allowed.com/'],
    ['the granted name after an escaped slash', 'https://evil.com%2F@allowed.com/'],
    ['an escaped host', 'https://allowed%2ecom/'],
    ['another port', 'https://allowed.com:8443/'],
    ['port 80', 'https://allowed.com:80/'],
    ['an empty port', 'https://allowed.com:/'],
    ['plain http', 'http://allowed.com/'],
    ['plain ws', 'ws://allowed.com/'],
    ['the bare name under a wildcard', 'https://wild.org/'],
    ['a look-alike under a wildcard', 'https://evilwild.org/'],
    ['a tab inside the host', 'https://allowed\t.com/'],
    ['a line break before the host', 'https://\nallowed.com/'],
    ['a leading space', ' https://allowed.com/'],
    ['a scheme-relative address', '//allowed.com/'],
    ['no slashes', 'https:allowed.com'],
    ['one slash', 'https:/allowed.com'],
    ['a data: address', 'data:text/html,<script>alert(1)</script>'],
    ['a blob: address', 'blob:https://allowed.com/1234'],
    ['a javascript: address', 'javascript:fetch("https://allowed.com")'],
    ['a file: address', 'file:///allowed.com/index.html'],
    ['about:blank', 'about:blank'],
    ['a punycode look-alike', 'https://xn--allowd-dva.com/'],
    ['an IP address', 'https://93.184.216.34/'],
    ['nothing', ''],
    ['not a string', { href: 'https://allowed.com/' }]
  ])('is not covered for %s', (_what, url) => {
    expect(urlIsGranted(url, granted)).toBe(false)
  })

  it('is covered by nothing when nothing is granted, or when a stored grant is not a clean domain', () => {
    expect(urlIsGranted('https://allowed.com/', [])).toBe(false)
    expect(urlIsGranted('https://allowed.com/', ['ALLOWED.com'])).toBe(false)
    expect(urlIsGranted('https://allowed.com/', ['*'])).toBe(false)
    expect(urlIsGranted('https://allowed.com/', ['*.com'])).toBe(false)
    expect(urlIsGranted('https://allowed.com/', ['https://allowed.com'])).toBe(false)
  })

  it('takes an outside address apart, or refuses to', () => {
    expect(parseOutsideUrl('https://API.Example.com:8443/a?b#c')).toEqual({ scheme: 'https', host: 'api.example.com', port: '8443' })
    expect(parseOutsideUrl('http://example.com')).toEqual({ scheme: 'http', host: 'example.com', port: '' })
    expect(parseOutsideUrl('http://localhost:9119/')).toBeNull()
    expect(parseOutsideUrl('http://192.168.1.1/')).toBeNull()
    expect(parseOutsideUrl('http://[::1]/')).toBeNull()
    expect(parseOutsideUrl('ftp://example.com/')).toBeNull()
    expect(parseOutsideUrl(`https://example.com/${'a'.repeat(5000)}`)).toBeNull()
  })
})
