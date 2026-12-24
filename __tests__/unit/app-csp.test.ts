/**
 * The policy every page of an app is written with (`docs/artifacts.md`
 * §8.3): what it names, that nothing ungranted is in it, and that the page
 * it is put in front of cannot get out from under it.
 */

import { describe, expect, it } from '@jest/globals'

import { buildAppCsp, isInertSvg, withAppCsp } from '@/apps/csp'

/** The policy as directive → sources. */
function directives(csp: string): Record<string, string[]> {
  return Object.fromEntries(
    csp.split(';').map(part => {
      const [name, ...sources] = part.trim().split(/\s+/)

      return [name!, sources]
    })
  )
}

const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'utf8'))

describe('the policy with nothing granted', () => {
  const policy = directives(buildAppCsp([]))

  it('allows nothing by default and no connection anywhere', () => {
    expect(policy['default-src']).toEqual(["'none'"])
    expect(policy['connect-src']).toEqual(["'none'"])
  })

  it('names no outside address in any directive', () => {
    expect(buildAppCsp([])).not.toMatch(/https?:|wss?:|\*/)
  })

  it('has no frames, plugins, workers, forms, base or peer connections', () => {
    for (const name of ['frame-src', 'child-src', 'object-src', 'worker-src', 'manifest-src', 'base-uri', 'form-action']) {
      expect(policy[name]).toEqual(["'none'"])
    }

    expect(policy.webrtc).toEqual(["'block'"])
  })

  it('lets the app run its own script, inline included, but not eval', () => {
    expect(policy['script-src']).toEqual(expect.arrayContaining(["'self'", "'unsafe-inline'"]))
    expect(policy['script-src']).not.toContain("'unsafe-eval'")
  })
})

describe('the policy with domains granted', () => {
  const policy = directives(buildAppCsp(['api.example.com', '*.cdn.example.org']))

  it('lets connections reach them over https and wss only', () => {
    expect(policy['connect-src']).toEqual(['https://api.example.com', 'https://*.cdn.example.org', 'wss://api.example.com', 'wss://*.cdn.example.org'])
  })

  it('lets pictures, media and fonts come from them', () => {
    for (const name of ['img-src', 'media-src', 'font-src']) {
      expect(policy[name]).toEqual(expect.arrayContaining(['https://api.example.com', 'https://*.cdn.example.org']))
    }
  })

  it('never lets script or style come from them', () => {
    expect(policy['script-src']!.join(' ')).not.toMatch(/example/)
    expect(policy['style-src']!.join(' ')).not.toMatch(/example/)
  })

  it('never names plain http or ws', () => {
    expect(buildAppCsp(['api.example.com'])).not.toMatch(/\bhttp:|\bws:/)
  })
})

describe('a grant that is not a clean domain', () => {
  it.each([
    ["api.example.com; script-src *"],
    ['api.example.com https://evil.com'],
    ["'unsafe-eval'"],
    ['*'],
    ['https://evil.com'],
    ['evil.com/path'],
    ['EVIL.com'],
    ['192.168.1.1'],
    ['localhost']
  ])('is left out of the policy: %s', domain => {
    const csp = buildAppCsp([domain, 'ok.example.com'])

    expect(csp).toBe(buildAppCsp(['ok.example.com']))
  })
})

describe('a page with the policy in front of it', () => {
  const csp = buildAppCsp(['api.example.com'])

  it('starts with a doctype, the encoding and the policy, ahead of every byte of the page', () => {
    const page = withAppCsp('<html><head><title>x</title></head><body>hi</body></html>', csp)

    expect(page.startsWith('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="')).toBe(true)
    expect(page.indexOf('Content-Security-Policy')).toBeLessThan(page.indexOf('<html>'))
    expect(page.endsWith('<html><head><title>x</title></head><body>hi</body></html>')).toBe(true)
  })

  it.each([
    ['a script before the head', '<script>fetch("https://evil.com")</script><head></head>'],
    ['a head inside a comment', '<!-- <head> --><script>1</script>'],
    ['a policy of its own first', '<meta http-equiv="Content-Security-Policy" content="default-src *"><script>1</script>'],
    ['an open comment', '<!--'],
    ['an open script', '<script>'],
    ['a closing tag for nothing', '</head></html><script>1</script>'],
    ['a byte order mark', '\ufeff<html></html>']
  ])('puts nothing of the page ahead of the policy: %s', (_what, html) => {
    const page = withAppCsp(html, csp)
    const head = page.slice(0, page.indexOf('\n'))

    expect(head).toBe(`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp.replace(/"/g, '&quot;')}">`)
    expect(page.slice(head.length + 1)).toBe(html.replace(/^\ufeff/, ''))
  })

  it('cannot have its policy attribute closed by what is in the policy', () => {
    const page = withAppCsp('<p>x</p>', 'default-src \'none\'"><script>alert(1)</script><meta x="')
    const head = page.slice(0, page.indexOf('\n'))

    expect(head).not.toContain('<script>')
    expect(head.match(/"/g)).toHaveLength(6)
  })
})

describe('an SVG that is only a picture', () => {
  it('is a plain drawing', () => {
    expect(isInertSvg(bytes('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="red"/></svg>'))).toBe(true)
    expect(isInertSvg(bytes('<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0L10 10"/><text>on the way = fine</text></svg>'))).toBe(
      true
    )
  })

  it.each([
    ['a script', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    ['a script in capitals', '<svg><SCRIPT>alert(1)</SCRIPT></svg>'],
    ['a namespaced script', '<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>'],
    ['a script that pulls a file', '<svg><script href="x.js"/></svg>'],
    ['an event handler', '<svg onload="alert(1)"></svg>'],
    ['an event handler with space', '<svg><circle onclick = "x()"/></svg>'],
    ['an event handler on a new line', '<svg\nonload="alert(1)"></svg>'],
    ['a javascript link', '<svg><a href="javascript:alert(1)"><text>x</text></a></svg>'],
    ['foreign content', '<svg><foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><img src=x></body></foreignObject></svg>'],
    ['a frame', '<svg><iframe src="https://evil.com"/></svg>'],
    ['an entity declaration', '<!DOCTYPE svg [<!ENTITY x "<script>alert(1)</script>">]><svg>&x;</svg>'],
    ['a stylesheet instruction', '<?xml-stylesheet href="https://evil.com/x.css"?><svg/>'],
    ['an embedded page', '<svg><image href="data:text/html,<script>1</script>"/></svg>'],
    ['an embedded svg', '<svg><image href="data:image/svg+xml;base64,AAAA"/></svg>'],
    ['a null byte', '<svg>\u0000</svg>']
  ])('is not one with %s', (_what, text) => {
    expect(isInertSvg(bytes(text))).toBe(false)
  })

  it('is not one in an encoding that is not UTF-8', () => {
    // UTF-16, where every pattern above would read as something else.
    expect(isInertSvg(new Uint8Array(Buffer.from('\ufeff<svg><script>alert(1)</script></svg>', 'utf16le')))).toBe(false)
    expect(isInertSvg(new Uint8Array([0x3c, 0x73, 0x76, 0x67, 0xff, 0x3e]))).toBe(false)
  })
})
