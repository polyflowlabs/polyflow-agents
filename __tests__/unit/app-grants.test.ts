/**
 * What the person has said about an app's domains (`docs/artifacts.md`
 * §8.3): the bookkeeping that decides what reaches an app's policy.
 */

import { describe, expect, it } from '@jest/globals'

import { effectiveDomains, grantFor, parseAppGrants, undecidedDomains, withDecision, withoutApp, type AppGrants } from '@/apps/grants'

describe('answers about an app\'s domains', () => {
  it('start as nothing allowed and everything still to ask', () => {
    const grant = grantFor({}, 'agent', 'app')

    expect(grant).toEqual({ granted: [], declined: [] })
    expect(effectiveDomains(grant, ['a.com', 'b.com'])).toEqual([])
    expect(undecidedDomains(grant, ['a.com', 'b.com'])).toEqual(['a.com', 'b.com'])
  })

  it('record what was allowed and what was refused, per agent and per app', () => {
    const grants = withDecision({}, 'agent', 'app', { allowed: ['a.com'], refused: ['b.com'] })

    expect(grantFor(grants, 'agent', 'app')).toEqual({ granted: ['a.com'], declined: ['b.com'] })
    expect(grantFor(grants, 'agent', 'other-app')).toEqual({ granted: [], declined: [] })
    expect(grantFor(grants, 'other-agent', 'app')).toEqual({ granted: [], declined: [] })
  })

  it('leave nothing to ask once every domain has an answer', () => {
    const grants = withDecision({}, 'agent', 'app', { allowed: ['a.com'], refused: ['b.com'] })
    const grant = grantFor(grants, 'agent', 'app')

    expect(undecidedDomains(grant, ['a.com', 'b.com'])).toEqual([])
    expect(effectiveDomains(grant, ['a.com', 'b.com'])).toEqual(['a.com'])
  })

  it('ask again only about a domain a new version adds', () => {
    const grants = withDecision({}, 'agent', 'app', { allowed: ['a.com'], refused: ['b.com'] })

    expect(undecidedDomains(grantFor(grants, 'agent', 'app'), ['a.com', 'b.com', 'c.com'])).toEqual(['c.com'])
  })

  it('do not carry a grant into a version that no longer asks for the domain', () => {
    const grants = withDecision({}, 'agent', 'app', { allowed: ['a.com', 'b.com'], refused: [] })

    expect(effectiveDomains(grantFor(grants, 'agent', 'app'), ['b.com'])).toEqual(['b.com'])
    expect(effectiveDomains(grantFor(grants, 'agent', 'app'), [])).toEqual([])
  })

  it('can be changed: an allowed domain refused, a refused one allowed', () => {
    let grants = withDecision({}, 'agent', 'app', { allowed: ['a.com'], refused: ['b.com'] })

    grants = withDecision(grants, 'agent', 'app', { allowed: ['b.com'], refused: ['a.com'] })

    expect(grantFor(grants, 'agent', 'app')).toEqual({ granted: ['b.com'], declined: ['a.com'] })
  })

  it('refuse a domain that is named both ways', () => {
    const grants = withDecision({}, 'agent', 'app', { allowed: ['a.com'], refused: ['a.com'] })

    expect(grantFor(grants, 'agent', 'app')).toEqual({ granted: [], declined: ['a.com'] })
  })

  it('do not change the answers they were made from', () => {
    const before: AppGrants = { agent: { app: { granted: ['a.com'], declined: [] } } }
    const after = withDecision(before, 'agent', 'app', { allowed: [], refused: ['a.com'] })

    expect(before.agent!.app).toEqual({ granted: ['a.com'], declined: [] })
    expect(after).not.toBe(before)
  })

  it('are forgotten with the app, and only that app', () => {
    let grants = withDecision({}, 'agent', 'app', { allowed: ['a.com'], refused: [] })

    grants = withDecision(grants, 'agent', 'kept', { allowed: ['k.com'], refused: [] })

    const after = withoutApp(grants, 'agent', 'app')

    expect(grantFor(after, 'agent', 'app')).toEqual({ granted: [], declined: [] })
    expect(grantFor(after, 'agent', 'kept')).toEqual({ granted: ['k.com'], declined: [] })
    expect(withoutApp(after, 'agent', 'app')).toBe(after)
    expect(withoutApp(after, 'nobody', 'app')).toBe(after)
  })

  it('are not found under names every object has', () => {
    expect(grantFor({}, '__proto__', 'constructor')).toEqual({ granted: [], declined: [] })
    expect(grantFor({}, 'constructor', 'prototype')).toEqual({ granted: [], declined: [] })
    expect(grantFor({ agent: {} }, 'agent', 'toString')).toEqual({ granted: [], declined: [] })
  })
})

describe('answers read back off disk', () => {
  it('come back as they were written', () => {
    const grants = withDecision({}, 'agent', 'app', { allowed: ['a.com'], refused: ['b.com'] })

    expect(parseAppGrants(JSON.parse(JSON.stringify(grants)))).toEqual(grants)
  })

  it.each([[null], [undefined], ['granted'], [42], [[]], [[{ granted: ['a.com'] }]]])('are nothing when the file holds %p', raw => {
    expect(parseAppGrants(raw)).toEqual({})
  })

  it('drop whatever is not the right shape, and never turn it into a grant', () => {
    const parsed = parseAppGrants({
      agent: {
        good: { granted: ['a.com', 7, null, { x: 1 }], declined: 'b.com' },
        bad: 'granted',
        list: ['a.com'],
        nothing: null
      },
      other: 'x',
      empty: []
    })

    expect(parsed).toEqual({ agent: { good: { granted: ['a.com'], declined: [] } } })
  })

  it('do not let a stored key reach the object\'s own machinery', () => {
    const parsed = parseAppGrants(JSON.parse('{"__proto__": {"app": {"granted": ["evil.com"], "declined": []}}, "agent": {"__proto__": {"granted": ["evil.com"], "declined": []}}}'))

    expect(grantFor(parsed, 'anyone', 'app')).toEqual({ granted: [], declined: [] })
    expect(grantFor(parsed, 'agent', 'anything')).toEqual({ granted: [], declined: [] })
    expect(({} as Record<string, unknown>).app).toBeUndefined()
  })

  it('still refuse a domain a tampered file lists both ways', () => {
    const parsed = parseAppGrants({ agent: { app: { granted: ['a.com'], declined: ['a.com'] } } })
    const grant = grantFor(parsed, 'agent', 'app')

    expect(effectiveDomains(grant, ['a.com'])).toEqual([])
  })
})
