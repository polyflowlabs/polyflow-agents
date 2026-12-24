/**
 * Where an app's web view may go (`docs/artifacts.md` §8.3): its own pages,
 * and nowhere else.
 */

import { describe, expect, it } from '@jest/globals'

import { isAppPageUrl, judgeAppNavigation, type AppNavigationRules } from '@/apps/navigation'

const rules: AppNavigationRules = {
  rootMarker: '/polyflow-apps/agent-1/abc123-v2/run/',
  pages: ['index.html', 'pages/about.html'],
  granted: ['allowed.com']
}

const ROOT = 'file:///var/mobile/Containers/Data/Application/1234/Library/Caches/polyflow-apps/agent-1/abc123-v2/run/'

const judge = (url: string, isTopFrame?: boolean) => judgeAppNavigation({ url, isTopFrame }, rules)

describe('a navigation inside an app', () => {
  it('is allowed to the app\'s own pages', () => {
    expect(judge(`${ROOT}index.html`)).toEqual({ action: 'allow' })
    expect(judge(`${ROOT}pages/about.html`)).toEqual({ action: 'allow' })
    expect(judge(`${ROOT}index.html?tab=2#top`, true)).toEqual({ action: 'allow' })
  })

  it('is allowed under either name the phone gives the folder', () => {
    expect(judge(`file:///private${ROOT.slice('file://'.length)}index.html`)).toEqual({ action: 'allow' })
  })

  it('is allowed when the folders above the app\'s have a name that needed escaping', () => {
    expect(judge(`file:///Users/Some%20One/Library/Caches${rules.rootMarker}index.html`)).toEqual({ action: 'allow' })
  })

  it.each([
    ['a file of the app that is not a page', `${ROOT}logo.svg`],
    ['a script of the app', `${ROOT}app.js`],
    ['the folder itself', ROOT],
    ['a page the manifest does not list', `${ROOT}other.html`],
    ['a climb out of the folder', `${ROOT}../../../secrets.html`],
    ['a climb that comes back', `${ROOT}pages/../index.html`],
    ['an escaped climb', `${ROOT}%2e%2e/index.html`],
    ['an escaped name', `${ROOT}index%2ehtml`],
    ['a backslash', `${ROOT}pages\\about.html`],
    ['another version of the app', ROOT.replace('-v2/', '-v1/') + 'index.html'],
    ['another app', ROOT.replace('abc123', 'zzz999') + 'index.html'],
    ['another agent\'s copy', ROOT.replace('agent-1', 'agent-2') + 'index.html'],
    ['the cache folder above', 'file:///var/mobile/Containers/Data/Application/1234/Library/Caches/index.html'],
    ['a system file', 'file:///etc/passwd'],
    ['the marker in a query', `file:///etc/passwd?${rules.rootMarker}index.html`],
    ['the marker in a fragment', `file:///etc/passwd#${rules.rootMarker}index.html`],
    ['a page name with something after it', `${ROOT}index.html/extra`],
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/html,<script>alert(1)</script>'],
    ['blob:', 'blob:null/1234'],
    ['about:blank', 'about:blank'],
    ['a phone number', 'tel:+15555555555'],
    ['mail', 'mailto:someone@example.com?body=secret'],
    ['another app\'s link', 'polyflow://settings'],
    ['an intent', 'intent://evil#Intent;scheme=http;end'],
    ['a content address', 'content://com.android.providers/x'],
    ['an ftp address', 'ftp://allowed.com/file'],
    ['a web address with a username', 'https://allowed.com@evil.com/'],
    ['this machine', 'http://localhost:9119/api/sessions'],
    ['a local address', 'http://192.168.1.1/admin'],
    ['nothing', '']
  ])('is blocked for %s', (_what, url) => {
    expect(judge(url)).toEqual({ action: 'block' })
  })

  it('is blocked in a frame, even to the app\'s own page', () => {
    expect(judge(`${ROOT}index.html`, false)).toEqual({ action: 'block' })
    expect(judge('https://allowed.com/', false)).toEqual({ action: 'block' })
  })

  it('is never loaded for a web address, granted or not — it is handed back to ask about', () => {
    expect(judge('https://allowed.com/docs?q=1')).toEqual({ action: 'external', url: 'https://allowed.com/docs?q=1', host: 'allowed.com', granted: true })
    expect(judge('https://evil.com/?data=secret')).toEqual({ action: 'external', url: 'https://evil.com/?data=secret', host: 'evil.com', granted: false })
    expect(judge('http://allowed.com/')).toMatchObject({ action: 'external', granted: false })
    expect(judge('https://allowed.com.evil.com/')).toMatchObject({ action: 'external', host: 'allowed.com.evil.com', granted: false })
  })

  it('has no pages when its marker is not a folder path', () => {
    expect(judgeAppNavigation({ url: `${ROOT}index.html` }, { ...rules, rootMarker: '' })).toEqual({ action: 'block' })
    expect(judgeAppNavigation({ url: `${ROOT}index.html` }, { ...rules, rootMarker: 'run' })).toEqual({ action: 'block' })
  })
})

describe('where the web view says it is', () => {
  it('is one of the app\'s pages or it is not', () => {
    expect(isAppPageUrl(`${ROOT}index.html#x`, rules)).toBe(true)
    expect(isAppPageUrl('https://allowed.com/', rules)).toBe(false)
    expect(isAppPageUrl('about:blank', rules)).toBe(false)
    expect(isAppPageUrl(`${ROOT}logo.svg`, rules)).toBe(false)
    expect(isAppPageUrl(undefined, rules)).toBe(false)
    expect(isAppPageUrl(42, rules)).toBe(false)
  })
})
