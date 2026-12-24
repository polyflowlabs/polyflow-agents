/**
 * What an app is made of, as the phone will accept it (`docs/artifacts.md`
 * §8.2): the manifest off the wire, the paths it may name, and the demo
 * agent's app, which must be a real one.
 */

import { describe, expect, it, jest } from '@jest/globals'
import { sha256 } from 'js-sha256'

import { buildAppCsp } from '@/apps/csp'
import { requestableDomains } from '@/apps/domains'
import { decodeUtf8 } from '@/apps/utf8'
import { appFileExtension, appPages, isAppId, isAppPath, MAX_APP_BYTES, MAX_APP_FILE_BYTES, MAX_APP_FILES, parseAppManifest, type AgentBackend, type Artifact } from '@/domain'
import { ARTIFACT_FILTERS, ARTIFACT_GLYPH, artifactFiltersFor, artifactRoute, artifactRowDetail, describeOrigin, isAppArtifact, kindLabel, matchesArtifactFilter } from '@/ui/artifacts'

// The demo backend reads a sent picture off disk through `expo-file-system`,
// whose native half is not here; nothing below sends one.
jest.mock('expo-file-system', () => ({ File: class {} }))

// eslint-disable-next-line import/first
import { MockBackend } from '@/backends/mock'
// eslint-disable-next-line import/first
import { DEMO_APP_FILES, DEMO_APP_ID, demoAppFile, demoAppManifest } from '@/backends/mock/demo-app'
// eslint-disable-next-line import/first
import { HermesRest } from '@/backends/hermes/rest'
// eslint-disable-next-line import/first
import { OpenAiCompatBackend } from '@/backends/openai-compat'

const HASH = 'a'.repeat(64)

function wire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: '7ea032778455c71a60a773d3',
    name: 'Tally',
    description: 'Counts things.',
    entry: 'index.html',
    files: [
      { path: 'index.html', size: 120, sha256: HASH },
      { path: 'js/app.js', size: 300, sha256: HASH }
    ],
    domains: ['api.example.com'],
    version: 2,
    profile: 'default',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides
  }
}

describe('a path an app\'s file may have', () => {
  it.each([['index.html'], ['css/style.css'], ['a/b/c/d/e/f.js'], ['img/logo-2_final.v3.png'], ['FONT.WOFF2'], ['data.json'], ['mod.mjs'], ['x.wasm']])('accepts %s', path => {
    expect(isAppPath(path)).toBe(true)
  })

  it.each([
    ['a climb', '../index.html'],
    ['a climb in the middle', 'a/../../index.html'],
    ['a dot folder', './index.html'],
    ['an absolute path', '/etc/passwd.html'],
    ['a home path', '~/index.html'],
    ['a drive', 'C:/index.html'],
    ['a backslash', 'a\\index.html'],
    ['a scheme', 'file:///index.html'],
    ['a web address', 'https://evil.com/x.js'],
    ['an empty segment', 'a//index.html'],
    ['a trailing slash', 'pages/'],
    ['a hidden file', '.htaccess.txt'],
    ['a hidden folder', '.git/config.txt'],
    ['a space', 'my page.html'],
    ['a null byte', 'index.html\u0000.png'],
    ['a line break', 'index\n.html'],
    ['an escape', 'index%2ehtml'],
    ['a query', 'index.html?x=1'],
    ['a fragment', 'index.html#x'],
    ['letters outside ASCII', 'café.html'],
    ['no extension', 'README'],
    ['a type an app may not hold', 'run.sh'],
    ['a server page', 'index.php'],
    ['an html type in disguise', 'index.xhtml'],
    ['a double extension ending badly', 'index.html.exe'],
    ['a folder nested too deep', 'a/b/c/d/e/f/g.js'],
    ['a path that is too long', `${'a'.repeat(120)}.js`],
    ['nothing', ''],
    ['a number', 7],
    ['a list', ['index.html']]
  ])('refuses %s', (_what, path) => {
    expect(isAppPath(path)).toBe(false)
  })

  it('has the type its last extension names', () => {
    expect(appFileExtension('a/b.min.JS')).toBe('js')
    expect(appFileExtension('a.b/readme')).toBe('')
    expect(appFileExtension('index.html')).toBe('html')
  })
})

describe('a manifest off the wire', () => {
  it('is read into the app the phone will run', () => {
    expect(parseAppManifest(wire(), true)).toEqual({
      id: '7ea032778455c71a60a773d3',
      name: 'Tally',
      description: 'Counts things.',
      entry: 'index.html',
      files: [
        { path: 'index.html', size: 120, sha256: HASH },
        { path: 'js/app.js', size: 300, sha256: HASH }
      ],
      domains: ['api.example.com'],
      version: 2,
      builtByPrimaryAgent: true,
      createdAt: 1000,
      updatedAt: 2000
    })
  })

  it('takes who built it from the backend, never from the wire', () => {
    expect(parseAppManifest(wire({ profile: 'default', builtByPrimaryAgent: true }), false)?.builtByPrimaryAgent).toBe(false)
    expect(parseAppManifest(wire({ profile: 'cloud', builtByPrimaryAgent: false }), true)?.builtByPrimaryAgent).toBe(true)
    expect(parseAppManifest(wire(), true)).not.toHaveProperty('profile')
  })

  it.each([
    ['not an object', 'app'],
    ['null', null],
    ['an id that could be a path', wire({ id: '../other' })],
    ['an id with a slash', wire({ id: 'a/b' })],
    ['no id', wire({ id: undefined })],
    ['no files', wire({ files: [] })],
    ['files that are not a list', wire({ files: { 'index.html': 'x' } })],
    ['too many files', wire({ files: Array.from({ length: MAX_APP_FILES + 1 }, (_, index) => ({ path: index === 0 ? 'index.html' : `f${index}.js`, size: 1, sha256: HASH })) })],
    ['a file with a climbing path', wire({ files: [{ path: 'index.html', size: 1, sha256: HASH }, { path: '../../evil.js', size: 1, sha256: HASH }] })],
    ['a file with no hash', wire({ files: [{ path: 'index.html', size: 1 }] })],
    ['a file with a short hash', wire({ files: [{ path: 'index.html', size: 1, sha256: 'abc' }] })],
    ['a file with a hash in capitals', wire({ files: [{ path: 'index.html', size: 1, sha256: 'A'.repeat(64) }] })],
    ['a file with no size', wire({ files: [{ path: 'index.html', sha256: HASH }] })],
    ['an empty file', wire({ files: [{ path: 'index.html', size: 0, sha256: HASH }] })],
    ['a file with a negative size', wire({ files: [{ path: 'index.html', size: -5, sha256: HASH }] })],
    ['a file with a fractional size', wire({ files: [{ path: 'index.html', size: 1.5, sha256: HASH }] })],
    ['a file larger than a file may be', wire({ files: [{ path: 'index.html', size: MAX_APP_FILE_BYTES + 1, sha256: HASH }] })],
    [
      'files larger together than an app may be',
      wire({ files: Array.from({ length: 5 }, (_, index) => ({ path: index === 0 ? 'index.html' : `f${index}.js`, size: MAX_APP_FILE_BYTES, sha256: HASH })) })
    ],
    ['the same path twice', wire({ files: [{ path: 'index.html', size: 1, sha256: HASH }, { path: 'index.html', size: 2, sha256: HASH }] })],
    ['two paths a phone\'s disk cannot tell apart', wire({ files: [{ path: 'index.html', size: 1, sha256: HASH }, { path: 'Index.HTML', size: 2, sha256: HASH }] })],
    ['a file and a folder of one name', wire({ files: [{ path: 'index.html', size: 1, sha256: HASH }, { path: 'a.js', size: 1, sha256: HASH }, { path: 'a.js/b.js', size: 1, sha256: HASH }] })],
    ['an entry that is not one of the files', wire({ entry: 'start.html' })],
    ['an entry that is not a page', wire({ entry: 'js/app.js' })],
    ['an entry that is not text', wire({ entry: 7, files: [{ path: 'main.html', size: 1, sha256: HASH }] })],
    ['no version', wire({ version: undefined })],
    ['version zero', wire({ version: 0 })],
    ['a fractional version', wire({ version: 1.5 })]
  ])('is refused whole for %s', (_what, raw) => {
    expect(parseAppManifest(raw, true)).toBeNull()
  })

  it('is within the size limit when it is exactly at it', () => {
    const files = Array.from({ length: MAX_APP_BYTES / MAX_APP_FILE_BYTES }, (_, index) => ({ path: index === 0 ? 'index.html' : `f${index}.js`, size: MAX_APP_FILE_BYTES, sha256: HASH }))

    expect(parseAppManifest(wire({ files }), true)?.files).toHaveLength(files.length)
  })

  it('opens at index.html when the host names no entry', () => {
    expect(parseAppManifest(wire({ entry: undefined }), true)?.entry).toBe('index.html')
  })

  it('keeps a name and description to one plain line each', () => {
    const manifest = parseAppManifest(wire({ name: `  Tally\n\u0000\u202e${'x'.repeat(200)}`, description: 7 }), true)!

    expect(manifest.name).not.toMatch(/[\n\u0000]/)
    expect(manifest.name.length).toBeLessThanOrEqual(60)
    expect(manifest.description).toBe('')
    expect(parseAppManifest(wire({ name: '' }), true)?.name).toBe('App')
  })

  it('passes the domains on for the phone to judge, and judges them strictly', () => {
    const manifest = parseAppManifest(wire({ domains: ['api.example.com', 'localhost', 7, 'https://evil.com', '*.example.org', 'hermes.box.net'] }), true)!

    expect(manifest.domains).toEqual(['api.example.com', 'localhost', 'https://evil.com', '*.example.org', 'hermes.box.net'])
    expect(requestableDomains(manifest.domains, 'hermes.box.net:9119')).toEqual(['api.example.com', '*.example.org'])
    expect(parseAppManifest(wire({ domains: 'api.example.com' }), true)?.domains).toEqual([])
  })

  it('names its pages: the only files a navigation may land on', () => {
    const manifest = parseAppManifest(wire({ files: [{ path: 'index.html', size: 1, sha256: HASH }, { path: 'pages/About.HTML', size: 1, sha256: HASH }, { path: 'logo.svg', size: 1, sha256: HASH }] }), true)!

    expect(appPages(manifest)).toEqual(['index.html', 'pages/About.HTML'])
  })

  it('knows an id from something that could be a path', () => {
    expect(isAppId('7ea032778455c71a60a773d3')).toBe(true)
    expect(isAppId('mock-app-tally')).toBe(true)
    expect(isAppId('..')).toBe(false)
    expect(isAppId('a/b')).toBe(false)
    expect(isAppId('')).toBe(false)
    expect(isAppId(7)).toBe(false)
  })
})

describe('text read strictly', () => {
  const bytes = (...values: number[]) => new Uint8Array(values)

  it('is the text when the bytes are UTF-8', () => {
    for (const text of ['', 'plain', 'café €5 😀', '\u0000 kept', '<svg>ok</svg>']) {
      expect(decodeUtf8(new Uint8Array(Buffer.from(text, 'utf8')))).toBe(text)
    }
  })

  it('keeps a byte order mark as the character it is, for the caller to drop', () => {
    expect(decodeUtf8(bytes(0xef, 0xbb, 0xbf, 0x61))).toBe('\ufeffa')
  })

  it.each([
    ['a stray continuation byte', bytes(0x61, 0x80)],
    ['a sequence cut short', bytes(0xe2, 0x82)],
    ['a start byte followed by plain text', bytes(0xc3, 0x28)],
    ['an overlong slash', bytes(0xc0, 0xaf)],
    ['an overlong less-than', bytes(0xe0, 0x80, 0xbc)],
    ['an encoded surrogate', bytes(0xed, 0xa0, 0x80)],
    ['a value past the last character', bytes(0xf4, 0x90, 0x80, 0x80)],
    ['a byte UTF-8 never uses', bytes(0xff)],
    ['UTF-16 text with its mark', new Uint8Array(Buffer.from('\ufeff<svg>', 'utf16le'))]
  ])('is nothing for %s', (_what, value) => {
    expect(decodeUtf8(value)).toBeNull()
  })
})

describe('the demo agent\'s app', () => {
  it('has a manifest the phone accepts, whose sizes and hashes are its files\'', () => {
    const manifest = demoAppManifest(5000)
    const parsed = parseAppManifest({ ...manifest }, false)

    expect(parsed).toEqual({ ...manifest, builtByPrimaryAgent: false })

    for (const file of manifest.files) {
      const bytes = demoAppFile(file.path)!

      expect(bytes.length).toBe(file.size)
      expect(sha256(bytes)).toBe(file.sha256)
    }

    expect(manifest.files.map(file => file.path).sort()).toEqual(Object.keys(DEMO_APP_FILES).sort())
    expect(demoAppFile('nothing.js')).toBeUndefined()
    expect(demoAppFile('constructor')).toBeUndefined()
  })

  it('asks for a domain the phone would put to the person, and reaches for nothing else', () => {
    const manifest = demoAppManifest(0)
    const domains = requestableDomains(manifest.domains)

    expect(domains).toEqual(manifest.domains)
    expect(domains.length).toBeGreaterThan(0)

    // Every outside address in the app's files is on a domain it declared.
    const addresses = Object.values(DEMO_APP_FILES).flatMap(text => text.match(/https?:\/\/[A-Za-z0-9.-]+/g) ?? [])

    for (const address of addresses) {
      const host = address.replace(/^https?:\/\//, '')

      expect(domains.includes(host) || host === 'www.w3.org').toBe(true)
    }

    expect(buildAppCsp(domains)).toContain(`https://${domains[0]}`)
  })

  it('is served by the demo backend, with storage that keeps what it is given', async () => {
    const backend = new MockBackend()

    expect(backend.capabilities.artifacts.apps).toBe(true)

    const manifest = await backend.getApp(DEMO_APP_ID)
    const entry = await backend.readAppFile(manifest.id, manifest.version, manifest.entry)

    expect(sha256(entry.bytes)).toBe(manifest.files.find(file => file.path === manifest.entry)!.sha256)
    await expect(backend.readAppFile(manifest.id, manifest.version, '../index.html')).rejects.toThrow()
    await expect(backend.getApp('no-such-app')).rejects.toThrow()

    expect(await backend.getAppData(DEMO_APP_ID, 'count')).toBeNull()
    await backend.setAppData(DEMO_APP_ID, 'count', { n: 3 })
    expect(await backend.getAppData(DEMO_APP_ID, 'count')).toEqual({ n: 3 })
    expect(await backend.listAppDataKeys(DEMO_APP_ID)).toEqual(['count'])
    await backend.deleteAppData(DEMO_APP_ID, 'count')
    expect(await backend.getAppData(DEMO_APP_ID, 'count')).toBeNull()
    expect(await backend.listAppDataKeys(DEMO_APP_ID)).toEqual([])
  })

  it('is in the demo agent\'s artifacts as an app', async () => {
    const page = await new MockBackend().listArtifacts({ limit: 200 })
    const row = page.artifacts.find(artifact => artifact.id === DEMO_APP_ID)

    expect(row?.kind).toBe('app')
  })
})

describe('a backend with no apps', () => {
  it('says so, and refuses each call', async () => {
    const backend: AgentBackend = new OpenAiCompatBackend({ host: 'llm.test:8080' } as never)

    expect(backend.capabilities.artifacts.apps).toBe(false)
    await expect(backend.getApp('x')).rejects.toThrow()
    await expect(backend.readAppFile('x', 1, 'index.html')).rejects.toThrow()
    await expect(backend.listAppDataKeys('x')).rejects.toThrow()
    await expect(backend.getAppData('x', 'k')).rejects.toThrow()
    await expect(backend.setAppData('x', 'k', 1)).rejects.toThrow()
    await expect(backend.deleteAppData('x', 'k')).rejects.toThrow()
  })
})

describe('HermesRest app routes', () => {
  const BASE = 'http://hermes.test:9119/api/plugins/polyflow_agents_push/apps/7ea032778455c71a60a773d3'

  function recording(body: unknown = {}) {
    const requests: { url: string; method: string; body: unknown }[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body })

      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    return { fetchImpl, requests }
  }

  it('asks for the manifest, a file at its version, and the stored data, each under the app\'s id', async () => {
    const { fetchImpl, requests } = recording({ keys: [], value: 1 })
    const rest = new HermesRest({ host: 'hermes.test:9119', fetchImpl })

    await rest.app('7ea032778455c71a60a773d3')
    await rest.appFile('7ea032778455c71a60a773d3', 4, 'js/app.js')
    await rest.appDataKeys('7ea032778455c71a60a773d3')
    await rest.appData('7ea032778455c71a60a773d3', 'score:1')
    await rest.putAppData('7ea032778455c71a60a773d3', 'score:1', { best: 3 })
    await rest.deleteAppData('7ea032778455c71a60a773d3', 'score:1')

    expect(requests.map(request => `${request.method} ${request.url}`)).toEqual([
      `GET ${BASE}`,
      `GET ${BASE}/files/js/app.js?v=4`,
      `GET ${BASE}/data`,
      `GET ${BASE}/data/score%3A1`,
      `PUT ${BASE}/data/score%3A1`,
      `DELETE ${BASE}/data/score%3A1`
    ])
    expect(JSON.parse(String(requests[4]!.body))).toEqual({ value: { best: 3 } })
  })

  it('names the profile on every one, so an agent only ever finds its own apps', async () => {
    const { fetchImpl, requests } = recording({ keys: [], value: 1 })
    const rest = new HermesRest({ host: 'hermes.test:9119', profile: 'cloud', fetchImpl })

    await rest.app('7ea032778455c71a60a773d3')
    await rest.appFile('7ea032778455c71a60a773d3', 4, 'index.html')
    await rest.appDataKeys('7ea032778455c71a60a773d3')
    await rest.appData('7ea032778455c71a60a773d3', 'k')
    await rest.putAppData('7ea032778455c71a60a773d3', 'k', 1)
    await rest.deleteAppData('7ea032778455c71a60a773d3', 'k')

    for (const request of requests) expect(new URL(request.url).searchParams.get('profile')).toBe('cloud')
  })

  it('cannot be walked out of the app\'s routes by an id, a path or a key', async () => {
    const { fetchImpl, requests } = recording({ value: 1 })
    const rest = new HermesRest({ host: 'hermes.test:9119', fetchImpl })

    // A slash in an id or a key is escaped, so it is one piece and not two.
    await rest.app('../../sessions')
    await rest.appData('abc', '../../data?profile=default')
    await rest.appFile('abc', 1, 'a b/c?d#e.js')

    for (const request of requests) {
      const url = new URL(request.url)

      expect(url.pathname.startsWith('/api/plugins/polyflow_agents_push/apps/')).toBe(true)
      expect(url.searchParams.get('profile')).toBeNull()
    }

    expect(new URL(requests[0]!.url).pathname).toBe('/api/plugins/polyflow_agents_push/apps/..%2F..%2Fsessions')
    expect(new URL(requests[2]!.url).pathname).toBe('/api/plugins/polyflow_agents_push/apps/abc/files/a%20b/c%3Fd%23e.js')

    // A piece that is only dots would be folded away when the URL is read,
    // and name another route. Nothing is sent for one.
    const before = requests.length

    for (const call of [
      () => rest.app('..'),
      () => rest.app('.'),
      () => rest.app(''),
      () => rest.appFile('abc', 1, '../../../artifacts/x/content'),
      () => rest.appFile('abc', 1, 'js/../../../sessions'),
      () => rest.appFile('abc', 1, './index.html'),
      () => rest.appFile('abc', 1, 'js//app.js'),
      () => rest.appFile('..', 1, 'index.html'),
      () => rest.appDataKeys('..'),
      () => rest.appData('abc', '..'),
      () => rest.appData('abc', '.'),
      () => rest.putAppData('abc', '..', 1),
      () => rest.deleteAppData('abc', '..'),
      () => rest.deleteAppData('..', 'k')
    ]) {
      await expect((async () => call())()).rejects.toThrow()
    }

    expect(requests).toHaveLength(before)
  })
})

describe('an app among the artifacts', () => {
  const app = { id: 'abc123', kind: 'app', origin: 'agent', tool: 'app_create', size: 412, version: 3, share: null } as unknown as Artifact
  const file = { ...app, kind: 'document', tool: 'write_file' } as unknown as Artifact

  it('is told apart, labelled and drawn as one', () => {
    expect(isAppArtifact(app)).toBe(true)
    expect(isAppArtifact(file)).toBe(false)
    expect(kindLabel('app')).toBe('App')
    expect(ARTIFACT_GLYPH.app).toBeTruthy()
    expect(ARTIFACT_GLYPH.app).not.toBe(ARTIFACT_GLYPH.other)
  })

  it('opens in the runner, where a file opens its detail screen', () => {
    expect(artifactRoute(app)).toBe('/apps/abc123')
    expect(artifactRoute(file)).toBe('/artifacts/abc123')
    expect(artifactRoute({ id: '../x', kind: 'app' })).toBe('/apps/..%2Fx')
  })

  it('says it is an app in its row, and gives no size', () => {
    expect(artifactRowDetail(app)).toBe('App · Built by the agent · v3')
    expect(artifactRowDetail(app)).not.toMatch(/\d+ B/)
    expect(describeOrigin({ origin: 'agent', tool: 'artifact_save' } as Artifact)).toBe('Saved by the agent')
  })

  it('goes to its detail screen on a backend that cannot run it', () => {
    expect(artifactRoute(app, false)).toBe('/artifacts/abc123')
  })

  it('brings its filter with it: a list with no app looks the way it did before apps', () => {
    expect(artifactFiltersFor([file]).map(option => option.key)).toEqual(['all', 'images', 'documents', 'sent'])
    expect(artifactFiltersFor([]).map(option => option.key)).toEqual(['all', 'images', 'documents', 'sent'])
    expect(artifactFiltersFor([file, app])).toEqual(ARTIFACT_FILTERS)
  })

  it('has a filter of its own', () => {
    const filter = ARTIFACT_FILTERS.find(candidate => candidate.key === 'apps')!

    expect(filter).toBeTruthy()
    expect(matchesArtifactFilter(app, filter.key)).toBe(true)
    expect(matchesArtifactFilter(file, filter.key)).toBe(false)
  })
})
