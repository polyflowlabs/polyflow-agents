/**
 * The UI runtime the phone puts beside every app (`docs/artifacts.md` §8.7):
 * that the committed files are the ones the build writes and the ones the
 * phone will accept, that they ask for nothing an app's page is refused, and
 * that what the agent is told about them is true — every example it is
 * given is run here, against the built script, in a page.
 *
 * The page is jsdom's, so this shows the script runs and the components
 * mount; it has no policy and no layout. `scripts/app-ui-smoke.mts` is the
 * same thing in a browser, under the policy, for whoever has one.
 */

import { describe, expect, it } from '@jest/globals'
import { JSDOM, VirtualConsole } from 'jsdom'
import { sha256 } from 'js-sha256'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { APP_BRIDGE_SCRIPT, lookScript } from '@/apps/bridge'
import { APP_UI_RESERVED, isReservedAppPath, usesAppUi } from '@/apps/ui'
import { APP_UI_SCRIPT, APP_UI_STYLES, APP_UI_VERSION, APP_UI_VERSIONS } from '@/apps/ui-runtime'
import { DEMO_APP_FILES } from '@/backends/mock/demo-app'

const root = join(__dirname, '..', '..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')
const script = read('assets/app-ui/polyflow-ui-js.appui')
const styles = read('assets/app-ui/polyflow-ui-css.appui')

interface ComponentDoc {
  summary: string
  props: Record<string, { type?: string; required?: boolean; note?: string }>
  example: string
  notes?: string
}

interface Reference {
  version: string
  library: string
  guide: { example: Record<string, string>; layout: Record<string, string> }
  icons: string[]
  components: Record<string, ComponentDoc>
  leftOut: Record<string, string>
}

/** What `app_ui_reference` answers from: the JSON inside the generated Python module. */
const reference = JSON.parse(/REFERENCE = json\.loads\(r'''([\s\S]*)'''\)/.exec(read('host/polyflow_agents_push/ui_reference.py'))![1]!) as Reference

describe('the committed runtime', () => {
  it('is what the build writes', () => {
    // Rebuilds from node_modules and compares, byte for byte, every file the
    // build owns. A change to the sources, or to a bundled package's version,
    // that was not followed by a rebuild fails here.
    expect(execFileSync(process.execPath, [join(root, 'scripts/build-app-ui.mjs'), '--check'], { cwd: root, encoding: 'utf8' })).toContain(`the committed runtime is ${APP_UI_VERSION}`)
  }, 60_000)

  it('is the size and hash the phone checks it against', () => {
    expect({ size: Buffer.byteLength(script), sha256: sha256(script) }).toEqual({ size: APP_UI_SCRIPT.size, sha256: APP_UI_SCRIPT.sha256 })
    expect({ size: Buffer.byteLength(styles), sha256: sha256(styles) }).toEqual({ size: APP_UI_STYLES.size, sha256: APP_UI_STYLES.sha256 })
  })

  it('names the versions that are installed, pinned exactly', () => {
    const wanted = JSON.parse(read('package.json')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> }
    const header = script.slice(0, script.indexOf('*/'))

    expect(APP_UI_VERSION).toBe(`${APP_UI_VERSIONS['@polyflowrobotics/ui-components']}-r1`)
    expect(APP_UI_VERSIONS['@polyflowrobotics/ui-components']).toBe('0.1.0')

    for (const [name, version] of Object.entries(APP_UI_VERSIONS)) {
      expect(JSON.parse(read(`node_modules/${name}/package.json`)).version).toBe(version)
      expect(header).toContain(`${name === 'react-dom' ? 'react-dom' : name} ${version}`)

      // A range would let the next install bundle something this stamp does not name.
      const declared = wanted.devDependencies[name] ?? wanted.dependencies[name]

      if (declared !== undefined) expect(declared).toBe(version)
    }

    expect(reference.version).toBe(APP_UI_VERSION)
    expect(read('assets/app-ui/THIRD_PARTY.md')).toContain(`| @polyflowrobotics/ui-components | 0.1.0 |`)
  })

  it('asks for nothing an app\'s page is refused', () => {
    // The policy (`apps/csp.ts`) has no 'unsafe-eval', no workers and no
    // connections. The build fails on these too; this is the committed file.
    for (const pattern of [/\beval\s*\(/, /\bnew\s+Function\b/, /\bnew\s+(?:Shared)?Worker\b/, /\bimportScripts\b/, /\bimport\s*\(/, /(?<![\w$.])fetch\s*\(/, /\bnew\s+(?:WebSocket|EventSource|XMLHttpRequest)\b/]) {
      expect(pattern.test(script)).toBe(false)
    }

    expect(styles).not.toMatch(/@import|@font-face/i)
    expect([...styles.matchAll(/url\(\s*["']?([^"')]*)/gi)].filter(match => !/^data:/i.test(match[1]!))).toEqual([])
    expect(styles).not.toContain('fonts.googleapis.com')
    expect(script).not.toContain('fonts.googleapis.com')
  })

  it('carries the notices of what is in it', () => {
    expect(script).toContain('Copyright (c) Meta Platforms, Inc. and affiliates.')
    expect(script).toContain('Copyright (c) TanStack')
    expect(script).toContain('Jed Watson')

    const note = read('assets/app-ui/THIRD_PARTY.md')

    for (const named of ['react-aria', 'Apache-2.0', 'htm', 'CC BY 4.0', '@tanstack/react-table', 'classnames']) expect(note).toContain(named)
  })
})

describe('the runtime\'s names in an app\'s folder', () => {
  it('are the phone\'s, whatever their case and whatever is under them', () => {
    expect(APP_UI_RESERVED).toEqual(['polyflow-ui.js', 'polyflow-ui.css'])

    for (const path of ['polyflow-ui.js', 'polyflow-ui.css', 'Polyflow-UI.js', 'POLYFLOW-UI.CSS', 'polyflow-ui.js/evil.js']) expect(isReservedAppPath(path)).toBe(true)
    for (const path of ['app.js', 'lib/polyflow-ui.js', 'polyflow-ui.min.js', 'polyflow-ui.json', 'my-polyflow-ui.js']) expect(isReservedAppPath(path)).toBe(false)
  })

  it('are the ones the host refuses', () => {
    const host = /RESERVED_NAMES = frozenset\(\{([^}]*)\}\)/.exec(read('host/polyflow_agents_push/apps.py'))![1]!

    expect([...host.matchAll(/"([^"]+)"/g)].map(match => match[1]).sort()).toEqual([...APP_UI_RESERVED].sort())
  })

  it('tell a page that needs the runtime from one that does not', () => {
    expect(usesAppUi(DEMO_APP_FILES['index.html']!)).toBe(true)
    expect(usesAppUi('<link rel="stylesheet" href="../polyflow-ui.css">')).toBe(true)
    expect(usesAppUi('<!doctype html><script src="app.js"></script>')).toBe(false)
  })

  it('are not among the demo app\'s own files, which link them', () => {
    expect(Object.keys(DEMO_APP_FILES).filter(isReservedAppPath)).toEqual([])
    expect(DEMO_APP_FILES['index.html']).toContain('<script src="polyflow-ui.js"></script>')
    expect(DEMO_APP_FILES['index.html']).toContain('<link rel="stylesheet" href="polyflow-ui.css">')
  })
})

/**
 * A page with the bridge and the runtime in it, as an app's page has them:
 * the bridge first, then the phone's look, then the runtime's script.
 * `phone` answers what the page posts.
 */
function page(theme: 'light' | 'dark' = 'dark') {
  const errors: string[] = []
  const posted: { method: string; params: Record<string, unknown> }[] = []
  const store: Record<string, unknown> = {}
  const virtualConsole = new VirtualConsole()

  virtualConsole.on('jsdomError', error => errors.push(String((error as Error).stack ?? error)))
  virtualConsole.on('error', (...args) => errors.push(args.map(String).join(' ')))
  virtualConsole.on('warn', (...args) => errors.push(args.map(String).join(' ')))

  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', { runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole })
  const { window } = dom

  window.ReactNativeWebView = {
    postMessage(text: string) {
      const message = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> }
      let value: unknown = null

      posted.push({ method: message.method, params: message.params })

      if (message.method === 'storage.get') value = Object.prototype.hasOwnProperty.call(store, String(message.params.key)) ? store[String(message.params.key)] : null
      if (message.method === 'storage.set') store[String(message.params.key)] = message.params.value

      window.setTimeout(() => window.__polyflowReply(JSON.stringify({ id: message.id, ok: true, value })), 0)
    }
  }

  window.eval(APP_BRIDGE_SCRIPT + lookScript({ theme, bottom: 34 }))
  window.eval(script)

  /**
   * Wait for the page to come to rest.
   *
   * Not a fixed pause: a stored value comes back on a timer and React draws
   * after that, and on a busy machine 30 ms was sometimes not enough for
   * either, which failed the build on a page that was merely still loading.
   * The page is at rest when what it shows and what it has asked for have
   * not changed for a few turns in a row.
   */
  const settle = async (quiet = 4, limit = 5000) => {
    const snapshot = () => `${posted.length}|${window.document.documentElement.outerHTML.length}|${window.document.body?.textContent ?? ''}`
    const started = Date.now()
    let last = snapshot()
    let same = 0

    while (same < quiet && Date.now() - started < limit) {
      await new Promise(resolve => setTimeout(resolve, 25))

      const now = snapshot()

      same = now === last ? same + 1 : 0
      last = now
    }
  }
  /** A press as react-aria hears one in jsdom: a click it takes for a keyboard's. */
  const press = async (element: { click(): void } | null | undefined) => {
    expect(element).toBeTruthy()
    element!.click()
    await settle()
  }

  return { window, document: window.document, errors, posted, store, settle, press, close: () => window.close() }
}

describe('the runtime in a page', () => {
  it('puts React, the components, the icons, the helpers and html on the page', () => {
    const { window, errors, close } = page()

    expect(typeof window.React.useState).toBe('function')
    expect(Object.keys(window.ReactDOM).sort()).toEqual(['createPortal', 'createRoot', 'flushSync'])
    expect(typeof window.html).toBe('function')
    expect(window.html`<p class="a">${'text'}</p>`).toMatchObject({ type: 'p', props: { class: 'a', children: 'text' } })
    expect(window.PolyflowApp.version).toBe(APP_UI_VERSION)
    expect(window.PolyflowApp.versions).toEqual(APP_UI_VERSIONS)
    expect(Object.keys(window.PolyflowApp).sort()).toEqual(['mount', 'useOverlayState', 'useStored', 'useTheme', 'useToast', 'version', 'versions'])
    expect(errors).toEqual([])
    close()
  })

  it('has every component and icon the agent is told about, and tells of every component it has', () => {
    const { window, close } = page()
    const exported = Object.keys(window.PolyflowUI).filter(name => /^[A-Z]/.test(name) && typeof window.PolyflowUI[name] === 'function')

    for (const name of Object.keys(reference.components)) expect(exported).toContain(name)
    // Nothing exported is passed over in silence: documented, or left out with a reason.
    expect(exported.filter(name => !(name in reference.components) && !(name in reference.leftOut))).toEqual([])
    expect(Object.keys(window.PolyflowIcons).sort()).toEqual(reference.icons)

    for (const name of reference.icons) expect(window.PolyflowIcons[name]).toMatchObject({ prefix: 'fas', icon: expect.any(Array) })

    close()
  })

  it('follows the phone\'s theme, and a change of it', async () => {
    const { window, document, settle, close } = page('dark')
    const root = document.documentElement

    expect(root.getAttribute('data-theme')).toBe('dark')
    expect([...root.classList]).toEqual(['theme-dark'])
    expect(root.style.getPropertyValue('--polyflow-safe-bottom')).toBe('34px')

    const seen: string[] = []

    window.PolyflowApp.mount(() => {
      seen.push(window.PolyflowApp.useTheme())

      return null
    })
    await settle()
    window.eval(lookScript({ theme: 'light' }))
    await settle()

    expect([...root.classList]).toEqual(['theme-light'])
    expect(root.style.getPropertyValue('--polyflow-safe-bottom')).toBe('0px')
    expect(seen).toEqual(['dark', 'light'])
    close()
  })

  it('keeps a page\'s own classes on <html>, and goes by the system where there is no phone', () => {
    const dom = new JSDOM('<!doctype html><html class="mine"><body></body></html>', { runScripts: 'outside-only' })

    dom.window.matchMedia = (query: string) => ({ matches: query.includes('dark') })
    dom.window.eval(script)

    expect([...dom.window.document.documentElement.classList]).toEqual(['mine', 'theme-dark'])
    dom.window.close()
  })

  it('runs the app the agent is shown in the tool\'s description, storing what is added', async () => {
    const { window, document, errors, posted, store, settle, close } = page()

    expect(reference.guide.example['index.html']).toContain('<script src="polyflow-ui.js"></script>')
    window.eval(reference.guide.example['app.js'])
    await settle()

    expect(document.body.textContent).toContain('Shopping')
    expect(document.body.textContent).toContain('Nothing yet.')
    expect(posted[0]).toEqual({ method: 'storage.get', params: { key: 'items' } })

    // Type, then add: the field hands its text to the app, the button stores it.
    const input = document.querySelector('input[placeholder="Add an item"]')
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!

    setValue.call(input, 'Oat milk')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
    await settle()
    ;[...document.querySelectorAll('button')].find(button => button.textContent === 'Add').click()
    await settle()

    expect(store.items).toEqual([{ name: 'Oat milk', done: false }])
    expect(document.body.textContent).toContain('Oat milk')
    expect(document.body.textContent).not.toContain('Nothing yet.')
    expect(document.querySelector('input[placeholder="Add an item"]').value).toBe('')

    document.querySelector('input[type="checkbox"]').click()
    await settle()

    expect(store.items).toEqual([{ name: 'Oat milk', done: true }])
    expect(errors).toEqual([])
    close()
  })

  it('runs the demo app', async () => {
    const { window, document, errors, store, settle, press, close } = page('light')

    window.eval(DEMO_APP_FILES['app.js'])
    await settle()

    expect(document.getElementById('count').textContent).toBe('0')
    await press([...document.querySelectorAll('button')].find(button => button.textContent === '+1'))
    await press([...document.querySelectorAll('button')].find(button => button.textContent === '+1'))
    expect(document.getElementById('count').textContent).toBe('2')
    expect(store.count).toBe(2)
    expect(document.body.textContent).toContain('light')
    expect(errors).toEqual([])
    close()
  })

  // The reference tells the agent where the published code does less than
  // its declarations say. Those notes are only true of one version: this
  // holds them to the runtime that is built, so a new version that puts one
  // right (as 0.1.0 did the first two) fails here until the note is changed.
  it('does what the reference says of it, where that is less than the library declares', async () => {
    const { window, document, errors, settle, close } = page()

    window.eval(`
      const { Alert, AutoComplete, SearchField, Switch } = PolyflowUI;
      window.__said = [];
      function Probe() {
        return html\`<div>
          <div id="search"><\${SearchField} placeholder="Find" defaultValue="tea" /></div>
          <div id="switch"><\${Switch} label="Never drawn" description="Drawn" onToggle=\${() => __said.push('toggle')} onChange=\${on => __said.push('change:' + on)}>Text<//></div>
          <div id="alert"><\${Alert} variant="error">Plain<//></div>
          <div id="complete"><\${AutoComplete} options=\${[{ label: 'a', value: 'a' }]} onSelected=\${() => {}} onRemoved=\${() => {}} /></div>
        </div>\`;
      }
      PolyflowApp.mount(Probe);`)
    await settle()

    // Put right in 0.1.0: a SearchField takes a value, a Switch draws its description.
    expect(document.querySelector('#search input').value).toBe('tea')
    expect(document.getElementById('switch').textContent).toBe('TextDrawn')

    // As it was: a Switch's `label` and `onToggle`, an Alert's `variant`, AutoComplete.
    document.querySelector('#switch input').click()
    await settle()
    expect(window.__said).toEqual(['change:true'])
    expect(document.querySelector('#alert > div').className.split(' ').filter((name: string) => name.startsWith('_'))).toHaveLength(1)
    expect(document.getElementById('complete').innerHTML).toBe('')
    expect(reference.leftOut.AutoComplete).toMatch(/Draws nothing/)
    expect(reference.components.Alert.notes).toMatch(/variant/)
    expect(reference.components.Switch.props).toHaveProperty('description')
    expect(reference.components.Switch.props).not.toHaveProperty('label')
    expect(reference.components.SearchField.props).toHaveProperty('value')
    expect(errors).toEqual([])
    close()
  })

  it.each(Object.entries(reference.components))('runs the example it gives for %s', async (name, doc) => {
    const { window, document, errors, settle, close } = page()

    // Exactly as given: a `function Example()` that an app could paste.
    window.eval(`${doc.example}\nPolyflowApp.mount(Example);`)
    await settle()

    const drawn = document.getElementById('root')

    expect(drawn.querySelectorAll('*').length + drawn.textContent.length).toBeGreaterThan(0)
    expect(errors).toEqual([])

    // What the example names is what the package has: every component it
    // takes from PolyflowUI and every icon it uses.
    for (const used of /const \{([^}]+)\} = PolyflowUI/.exec(doc.example)?.[1]?.split(',') ?? []) expect(typeof window.PolyflowUI[used.trim()]).toBe('function')
    for (const [, icon] of doc.example.matchAll(/PolyflowIcons\.(\w+)/g)) expect(reference.icons).toContain(icon)

    expect(doc.summary.length).toBeGreaterThan(10)
    expect(name in reference.leftOut).toBe(false)
    close()
  })
})
