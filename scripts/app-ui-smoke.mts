/**
 * The UI runtime, run in a real browser the way the phone would run it.
 *
 *     node --experimental-strip-types --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *       --import ./scripts/node-resolve.mjs scripts/app-ui-smoke.mts [--shots <dir>]
 *
 * Not part of CI: it needs Google Chrome (or `CHROME=/path/to/chrome`). What
 * CI runs is `__tests__/unit/app-ui-runtime.test.ts`, which renders the same
 * things without a browser and so without a policy.
 *
 * It lays a folder out as `platform/app-cache.ts` does — the demo app's files,
 * each page with the real policy (`buildAppCsp`, `withAppCsp`) written at its
 * top, and the runtime's two files beside them under their reserved names —
 * and opens it from `file://` in headless Chrome, with the real bridge script
 * injected before the page's first byte and a stand-in for the phone's end
 * of it. Then it checks that the page drew, that tapping it works, that the
 * theme and the insets arrived, and that the browser reported no policy
 * violation, no error and no request outside the folder.
 *
 * A second page renders every example in the agent's reference, a third is
 * the app the agent is shown in `app_create`'s description, and a fourth is
 * the control: a page that *does* try `eval`, an inline frame and an outside
 * request, to prove this run would have seen a violation had there been one.
 *
 * What this does not show: anything about WKWebView or Android's WebView,
 * `file://` access as those two grant it, the phone's fonts, or touch. It is
 * desktop Chrome.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { APP_BRIDGE_SCRIPT, lookScript } from '../src/apps/bridge.ts'
import { buildAppCsp, withAppCsp } from '../src/apps/csp.ts'
import { APP_UI_SCRIPT, APP_UI_STYLES } from '../src/apps/ui-runtime.ts'
import { DEMO_APP_FILES } from '../src/backends/mock/demo-app.ts'
import { GUIDE, REFERENCE } from './app-ui/reference.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const shotsAt = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null

const chrome = [process.env.CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(
  path => path && existsSync(path)
)

if (!chrome) {
  console.error('app-ui-smoke: no Chrome found. Set CHROME to its path.')
  process.exit(2)
}

// ── The folder, as the phone lays one out ────────────────────────────────────

const work = mkdtempSync(join(tmpdir(), 'polyflow-app-ui-'))
const run = join(work, 'polyflow-apps', 'agent', 'mock-app-tally-v1', 'run')
const csp = buildAppCsp([])

mkdirSync(run, { recursive: true })

const lay = (path: string, text: string) => writeFileSync(join(run, path), path.endsWith('.html') ? withAppCsp(text, csp) : text)

for (const [path, text] of Object.entries(DEMO_APP_FILES)) lay(path, text)

writeFileSync(join(run, APP_UI_SCRIPT.name), readFileSync(join(root, 'assets/app-ui/polyflow-ui-js.appui')))
writeFileSync(join(run, APP_UI_STYLES.name), readFileSync(join(root, 'assets/app-ui/polyflow-ui-css.appui')))

const page = (body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="polyflow-ui.css"></head><body>${body}</body></html>`

// Every example, each in a root of its own so one that throws does not take the rest with it.
const names = Object.keys(REFERENCE)

lay('reference.html', page('<main class="pf-page" id="examples"></main><script src="polyflow-ui.js"></script><script src="reference.js"></script>'))
lay(
  'reference.js',
  `window.__examples = {};
class Boundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error: String(error && error.stack || error) }; }
  componentDidCatch(error) { window.__examples[this.props.name] = String(error && error.stack || error); }
  render() { return this.state.error ? html\`<pre>\${this.state.error}</pre>\` : this.props.children; }
}
${names.map(name => `window.__examples[${JSON.stringify(name)}] = null;\n(function () {\n${REFERENCE[name]!.example}\n  var host = document.createElement('section'); host.id = 'example-${name}'; host.className = 'pf-stack';\n  var title = document.createElement('h6'); title.textContent = ${JSON.stringify(name)}; host.appendChild(title);\n  var slot = document.createElement('div'); host.appendChild(slot); document.getElementById('examples').appendChild(host);\n  PolyflowApp.mount(function () { return html\`<\${Boundary} name=${JSON.stringify(name)}><\${Example} /><//>\`; }, slot);\n})();`).join('\n')}
`
)

// The app the agent is shown in `app_create`'s description, as it would send it.
mkdirSync(join(run, 'guide'))
lay('guide/index.html', GUIDE.example['index.html'].replaceAll('polyflow-ui.', '../polyflow-ui.'))
lay('guide/app.js', GUIDE.example['app.js'])

// The control: things the policy must refuse, each of which this run must see refused.
lay(
  'control.html',
  page(`<p id="out"></p><script>
var seen = [];
try { eval('seen.push("eval ran")'); } catch (error) { seen.push('eval refused'); }
try { new Function('return 1')(); seen.push('Function ran'); } catch (error) { seen.push('Function refused'); }
try { new Worker('app.js'); seen.push('worker started'); } catch (error) { seen.push('worker refused'); }
var frame = document.createElement('iframe'); frame.src = 'index.html'; document.body.appendChild(frame);
var image = new Image(); image.src = 'https://example.com/pixel.png';
fetch('https://example.com/data.json').then(function () { seen.push('fetch answered'); }, function () { seen.push('fetch refused'); }).then(function () {
  document.getElementById('out').textContent = seen.join(', ');
});
</script>`)
)

// ── Chrome, over its debugging socket ────────────────────────────────────────

const browser = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank'], {
  stdio: ['ignore', 'ignore', 'pipe']
})

const endpoint = await new Promise<string>((resolve, reject) => {
  let text = ''
  const timer = setTimeout(() => reject(new Error('Chrome did not start')), 20_000)

  browser.stderr.on('data', chunk => {
    text += String(chunk)

    const found = /DevTools listening on (ws:\/\/\S+)/.exec(text)

    if (found) {
      clearTimeout(timer)
      resolve(found[1]!)
    }
  })
  browser.on('exit', () => reject(new Error(`Chrome exited: ${text.slice(-400)}`)))
})

const { port } = new URL(endpoint)

interface Session {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>
  on(handler: (method: string, params: Record<string, unknown>) => void): void
  close(): void
}

async function openTab(): Promise<Session> {
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json()) as { webSocketDebuggerUrl: string }
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  const waiting = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>()
  const handlers: ((method: string, params: Record<string, unknown>) => void)[] = []
  let next = 1

  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve)
    socket.addEventListener('error', () => reject(new Error('could not reach the tab')))
  })

  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: Record<string, unknown> }

    if (message.id && waiting.has(message.id)) {
      const entry = waiting.get(message.id)!

      waiting.delete(message.id)

      if (message.error) entry.reject(new Error(message.error.message))
      else entry.resolve(message.result as never)
    } else if (message.method) {
      for (const handler of handlers) handler(message.method, message.params ?? {})
    }
  })

  return {
    send: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = next++

        waiting.set(id, { resolve, reject })
        socket.send(JSON.stringify({ id, method, params }))
      }),
    on: handler => handlers.push(handler),
    close: () => socket.close()
  }
}

/**
 * The phone's end of the bridge, in the page: answers `storage.*` from a
 * map, `app.info` with a fixed answer, and records every message. In the
 * app this is `app/apps/[id].tsx`; here it only has to be there.
 */
const PHONE = `(function () {
  var store = {}; window.__posted = [];
  window.ReactNativeWebView = { postMessage: function (text) {
    window.__posted.push(text);
    var message = JSON.parse(text); var value = null;
    if (message.method === 'storage.get') value = Object.prototype.hasOwnProperty.call(store, message.params.key) ? store[message.params.key] : null;
    if (message.method === 'storage.set') store[message.params.key] = message.params.value;
    if (message.method === 'storage.keys') value = Object.keys(store);
    if (message.method === 'app.info') value = { id: 'mock-app-tally', name: 'Tally', version: 1, theme: 'dark' };
    if (message.method === 'ask') value = 'Seven is the most popular favourite number.';
    setTimeout(function () { window.__polyflowReply(JSON.stringify({ id: message.id, ok: true, value: value })); }, 5);
  } };
  window.__violations = [];
  document.addEventListener('securitypolicyviolation', function (event) {
    window.__violations.push(event.violatedDirective + ' ' + (event.blockedURI || 'inline'));
  });
})();`

interface Seen {
  errors: string[]
  requests: string[]
}

async function open(file: string, theme: 'light' | 'dark'): Promise<{ tab: Session; seen: Seen; evaluate: <T>(expression: string) => Promise<T> }> {
  const tab = await openTab()
  const seen: Seen = { errors: [], requests: [] }

  tab.on((method, params) => {
    if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails as { text?: string; exception?: { description?: string } }

      seen.errors.push(`uncaught: ${details.exception?.description ?? details.text}`)
    }

    if (method === 'Runtime.consoleAPICalled' && (params.type === 'error' || params.type === 'warning')) {
      seen.errors.push(`console.${params.type}: ${(params.args as { value?: unknown; description?: string }[]).map(arg => arg.value ?? arg.description).join(' ')}`)
    }

    if (method === 'Log.entryAdded') {
      const entry = params.entry as { level: string; source: string; text: string }

      // The policy names `webrtc`, which Chrome does not know and says so
      // (`src/apps/csp.ts` says why it is there anyway). Not this run's news.
      if (entry.text.includes("Unrecognized Content-Security-Policy directive 'webrtc'")) return

      if (entry.level === 'error' || entry.source === 'security') seen.errors.push(`${entry.source}: ${entry.text}`)
    }

    if (method === 'Network.requestWillBeSent') seen.requests.push((params.request as { url: string }).url)
  })

  await tab.send('Page.enable')
  await tab.send('Runtime.enable')
  await tab.send('Log.enable')
  await tab.send('Network.enable')
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  // What `injectedJavaScriptBeforeContentLoaded` is on the phone: the bridge, and how the phone looks.
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: PHONE + APP_BRIDGE_SCRIPT + lookScript({ theme, bottom: 34 }) })

  const loaded = new Promise<void>(resolve => tab.on(method => method === 'Page.loadEventFired' && resolve()))

  await tab.send('Page.navigate', { url: pathToFileURL(join(run, file)).href })
  await loaded

  const evaluate = async <T,>(expression: string): Promise<T> => {
    const result = await tab.send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    })

    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)

    return result.result.value
  }

  return { tab, seen, evaluate }
}

const settle = (ms = 250) => new Promise(resolve => setTimeout(resolve, ms))

async function shot(tab: Session, name: string): Promise<void> {
  if (!shotsAt) return

  mkdirSync(shotsAt, { recursive: true })

  const { data } = await tab.send<{ data: string }>('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })

  writeFileSync(join(shotsAt, `${name}.png`), Buffer.from(data, 'base64'))
}

/** A real tap, as the browser's own input: press and release at the element's middle. */
async function tap(tab: Session, evaluate: <T>(expression: string) => Promise<T>, selector: string): Promise<void> {
  const at = await evaluate<{ x: number; y: number } | null>(
    `(function () { var el = ${selector}; if (!el) return null; el.scrollIntoView({ block: 'center' }); var box = el.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 }; })()`
  )

  assert.ok(at, `nothing to tap: ${selector}`)

  for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 })

  await settle()
}

const button = (text: string) => `Array.from(document.querySelectorAll('button')).find(function (el) { return el.textContent.trim() === ${JSON.stringify(text)}; })`
const inFolder = (url: string) => url.startsWith(pathToFileURL(run).href + '/')

let failed = false

try {
  // ── 1. The demo app, dark ──────────────────────────────────────────────────
  {
    const { tab, seen, evaluate } = await open('index.html', 'dark')

    await settle(500)

    assert.equal(await evaluate('typeof React.createElement + typeof ReactDOM.createRoot + typeof html + typeof PolyflowUI.Button + typeof PolyflowApp.mount + typeof PolyflowIcons.trash'), 'functionfunctionfunctionfunctionfunctionobject')
    assert.equal(await evaluate('document.documentElement.getAttribute("data-theme")'), 'dark')
    assert.equal(await evaluate('document.documentElement.classList.contains("theme-dark")'), true)
    assert.equal(await evaluate('getComputedStyle(document.documentElement).getPropertyValue("--polyflow-safe-bottom").trim()'), '34px')
    assert.equal(await evaluate('getComputedStyle(document.body).paddingBottom'), '34px', 'the page keeps clear of the home indicator')

    const darkBackground = await evaluate<string>('getComputedStyle(document.body).backgroundColor')

    assert.equal(await evaluate('document.getElementById("count").textContent'), '0', 'the stored count was read')
    await tap(tab, evaluate, button('+1'))
    await tap(tab, evaluate, button('+1'))
    assert.equal(await evaluate('document.getElementById("count").textContent'), '2')
    assert.deepEqual(
      await evaluate('window.__posted.map(function (text) { var m = JSON.parse(text); return m.method + (m.params.key ? ":" + m.params.key : "") + (m.method === "storage.set" ? "=" + JSON.stringify(m.params.value) : ""); }).filter(function (line) { return line.indexOf("count") !== -1; })'),
      ['storage.get:count', 'storage.set:count=1', 'storage.set:count=2'],
      'each tap was saved through the bridge'
    )

    await tap(tab, evaluate, 'document.querySelectorAll("[role=radiogroup] [role=radio]")[2]')
    assert.equal(await evaluate(`Boolean(${button('+10')})`), true, 'the segmented toggle changed the step')
    assert.equal(await evaluate('window.__posted.some(function (text) { var m = JSON.parse(text); return m.method === "storage.set" && m.params.key === "step" && m.params.value === 10; })'), true, 'and the step was saved')

    await tap(tab, evaluate, button('Ask the agent about this number'))
    await settle(200)
    assert.equal(await evaluate('document.getElementById("answer").textContent'), 'Seven is the most popular favourite number.')

    await tap(tab, evaluate, button('Try an outside address'))
    await settle(300)
    assert.match(await evaluate<string>('document.getElementById("outside").textContent'), /^Blocked or unreachable/, 'an address that was not allowed is refused')
    assert.deepEqual(await evaluate('window.__violations'), ['connect-src https://api.open-meteo.com/v1/forecast?latitude=51.5&longitude=-0.12&current=temperature_2m'], 'and that refusal is the only one')

    await tap(tab, evaluate, button('Reset'))
    assert.equal(await evaluate('document.getElementById("count").textContent'), '0')
    assert.match(await evaluate<string>('document.body.textContent'), /Back to zero/, 'the toast is drawn')
    await shot(tab, 'demo-dark')

    // The phone changes theme while the app is open.
    await evaluate(lookScript({ theme: 'light', bottom: 0 }))
    await settle()
    assert.equal(await evaluate('document.documentElement.classList.contains("theme-light") && !document.documentElement.classList.contains("theme-dark")'), true)
    assert.notEqual(await evaluate<string>('getComputedStyle(document.body).backgroundColor'), darkBackground, 'the page is repainted in the other theme')
    assert.match(await evaluate<string>('document.body.textContent'), /light/, 'and a component that reads the theme is drawn again')
    assert.equal(await evaluate('getComputedStyle(document.body).paddingBottom'), '0px')
    await shot(tab, 'demo-light')

    const outside = seen.requests.filter(url => !inFolder(url))
    const errors = seen.errors.filter(text => !text.includes('api.open-meteo.com'))

    assert.deepEqual(errors, [], 'the demo app logs no error but the refusal it asked for')
    assert.deepEqual(outside, [], 'and no request leaves its folder: the refused one was never sent')
    assert.deepEqual(seen.requests.filter(inFolder).map(url => url.slice(url.lastIndexOf('/') + 1)).sort(), ['app.js', 'index.html', 'polyflow-ui.css', 'polyflow-ui.js', 'style.css'])
    console.log('ok  the demo app runs under the policy: draws, stores, asks, follows the theme; one refusal, the one it asked for')
    tab.close()
  }

  // ── 2. Every example in the reference, in both themes ─────────────────────
  for (const theme of ['light', 'dark'] as const) {
    const { tab, seen, evaluate } = await open('reference.html', theme)

    await settle(600)

    const examples = await evaluate<Record<string, string | null>>('window.__examples')
    const broken = Object.entries(examples).filter(([, error]) => error !== null)

    assert.deepEqual(Object.keys(examples).sort(), [...names].sort())
    assert.deepEqual(broken, [], 'no example throws')

    for (const name of names) {
      assert.ok(await evaluate<number>(`document.querySelector('#example-${name} > div').textContent.length + document.querySelectorAll('#example-${name} > div *').length`) > 0, `${name} draws something`)
    }

    if (theme === 'light') {
      // The examples that hold state, driven the way a finger would.
      await tap(tab, evaluate, button('Tapped 0'))
      assert.equal(await evaluate(`Boolean(${button('Tapped 1')})`), true, 'Button: onPress')

      await tap(tab, evaluate, '(document.querySelector("#example-Checkbox input") || {}).closest && document.querySelector("#example-Checkbox input").closest("label")')
      assert.match(await evaluate<string>('document.querySelector("#example-Checkbox").textContent'), /Done$/, 'Checkbox: onChange')

      await tap(tab, evaluate, 'document.querySelector("#example-Switch input").closest("label")')
      assert.match(await evaluate<string>('document.querySelector("#example-Switch").textContent'), /Reminders are off/, 'Switch: onChange')

      await evaluate('document.querySelector("#example-TextField input").focus()')
      await tab.send('Input.insertText', { text: 'Ada' })
      await settle()
      await tap(tab, evaluate, button('Greet'))
      assert.match(await evaluate<string>('document.querySelector("#example-TextField").textContent'), /Hello, Ada/, 'TextField: onChange')

      await evaluate('document.querySelector("#example-SearchField input").focus()')
      await tab.send('Input.insertText', { text: 'an' })
      await settle()
      assert.match(await evaluate<string>('document.querySelector("#example-SearchField").textContent'), /Banana$/, 'SearchField: onChange')

      await tap(tab, evaluate, 'Array.from(document.querySelectorAll("#example-NumberField button")).find(function (el) { return el.textContent === "+"; })')
      assert.match(await evaluate<string>('document.querySelector("#example-NumberField").textContent'), /750 ml/, 'NumberField: step')

      await tap(tab, evaluate, 'Array.from(document.querySelectorAll("#example-Tabs [role=tab]")).find(function (el) { return el.textContent === "This week"; })')
      assert.match(await evaluate<string>('document.querySelector("#example-Tabs").textContent'), /11 tasks this week/, 'Tabs: selection')

      await tap(tab, evaluate, 'document.querySelector("#example-Select button")')
      await tap(tab, evaluate, 'Array.from(document.querySelectorAll("[role=option]")).find(function (el) { return el.textContent === "Coffee"; })')
      assert.match(await evaluate<string>('document.querySelector("#example-Select").textContent'), /You chose coffee/, 'Select: onSelectionChange')

      await tap(tab, evaluate, button('Actions'))
      await tap(tab, evaluate, 'Array.from(document.querySelectorAll("[role=menuitem]")).find(function (el) { return el.textContent === "Rename"; })')
      assert.match(await evaluate<string>('document.querySelector("#example-MenuButton").textContent'), /Chose: rename/, 'MenuButton: actions')

      await tap(tab, evaluate, button('Delete list'))
      assert.match(await evaluate<string>('document.body.textContent'), /This cannot be undone/, 'Modal: opens')
      await shot(tab, 'reference-modal')
      await tap(tab, evaluate, button('Delete'))
      assert.match(await evaluate<string>('document.querySelector("#example-Modal").textContent'), /Deleted/, 'Modal: closes and acts')
      assert.doesNotMatch(await evaluate<string>('document.body.textContent'), /This cannot be undone/)

      await tap(tab, evaluate, 'document.querySelector("#example-ToastProvider button")')
      assert.equal(await evaluate('Array.from(document.querySelectorAll("body *")).some(function (el) { return el.children.length === 0 && el.textContent === "Saved"; })'), true, 'useToast')

      // What 0.1.0 added.
      await evaluate('document.querySelector("#example-TextArea textarea").focus()')
      await tab.send('Input.insertText', { text: 'Rain.' })
      await settle()
      assert.match(await evaluate<string>('document.querySelector("#example-TextArea").textContent'), /5 characters/, 'TextArea: onChange')

      await tap(tab, evaluate, 'document.querySelectorAll("#example-SegmentedToggle [role=radio]")[0]')
      assert.match(await evaluate<string>('document.querySelector("#example-SegmentedToggle").textContent'), /Showing this day/, 'SegmentedToggle: onChange')

      await tap(tab, evaluate, 'Array.from(document.querySelectorAll("#example-ButtonGroup button")).find(function (el) { return el.textContent === "Grid"; })')
      assert.match(await evaluate<string>('document.querySelector("#example-ButtonGroup").textContent'), /Laid out as a grid/, 'ButtonGroup: onChange')

      await tap(tab, evaluate, 'Array.from(document.querySelectorAll("#example-SplitButton button")).find(function (el) { return el.textContent === "Save"; })')
      assert.match(await evaluate<string>('document.querySelector("#example-SplitButton").textContent'), /Chose: save/, 'SplitButton: onPress')
      await tap(tab, evaluate, 'Array.from(document.querySelectorAll("#example-SplitButton button")).find(function (el) { return el.textContent !== "Save"; })')
      await tap(tab, evaluate, 'Array.from(document.querySelectorAll("[role=menuitem]")).find(function (el) { return el.textContent === "Save a copy"; })')
      assert.match(await evaluate<string>('document.querySelector("#example-SplitButton").textContent'), /Chose: copy/, 'SplitButton: actions')

      await tap(tab, evaluate, 'Array.from(document.querySelectorAll("#example-List button")).find(function (el) { return el.textContent.indexOf("Eggs") === 0; })')
      assert.match(await evaluate<string>('document.querySelector("#example-List").textContent'), /Chosen: eggs/, 'List: a row acts')

      await tap(tab, evaluate, 'document.querySelector("#example-PageHeader header button")')
      await settle()
      assert.equal(await evaluate('document.activeElement && document.activeElement.tagName'), 'INPUT', 'PageHeader: the search opens with the cursor in it')
      await tab.send('Input.insertText', { text: 'an' })
      await settle()
      assert.match(await evaluate<string>('document.querySelector("#example-PageHeader").textContent'), /Banana$/, 'PageHeader: search')
      await evaluate('document.activeElement.blur()')

      await tap(tab, evaluate, button('View picture'))
      assert.equal(await evaluate('document.querySelectorAll("body > div img[alt=\\"A blue rectangle\\"]").length'), 1, 'Lightbox: opens over the page')
      assert.ok((await evaluate<number>('document.querySelector("body > div img").getBoundingClientRect().width')) > 100, 'Lightbox: the picture has a size')
      await shot(tab, 'reference-lightbox')
      await tap(tab, evaluate, 'document.querySelector("button[aria-label=Close]")')
      assert.equal(await evaluate('document.querySelectorAll("img[alt=\\"A blue rectangle\\"]").length'), 0, 'Lightbox: closes')

      await tap(tab, evaluate, 'document.querySelector("#example-Link a, #example-Link [role=link]")')
      assert.match(await evaluate<string>('document.querySelector("#example-Link").textContent'), /Built with the Polyflow UI runtime/, 'Link: onPress')
    }

    // The three that stayed light on a dark page in 0.0.9. What is behind
    // each one's text is dark in dark and light in light.
    for (const [name, selector] of [['Alert', '#example-Alert > div > *'], ['SearchField', '#example-SearchField input'], ['a plain Button', '#example-PopoverButton button']] as const) {
      const lightness = await evaluate<number>(`(function () {
        var el = document.querySelector(${JSON.stringify(selector)}); var canvas = document.createElement('canvas').getContext('2d');
        for (; el; el = el.parentElement) {
          canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = getComputedStyle(el).backgroundColor; canvas.fillRect(0, 0, 1, 1);
          var p = canvas.getImageData(0, 0, 1, 1).data;
          if (p[3] > 200) return (0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255;
        }
        return -1;
      })()`)

      if (theme === 'dark') assert.ok(lightness >= 0 && lightness < 0.25, `${name} is dark on a dark page (${lightness})`)
      else assert.ok(lightness > 0.75, `${name} is light on a light page (${lightness})`)
    }

    await shot(tab, `reference-${theme}`)
    assert.deepEqual(await evaluate('window.__violations'), [], `no policy violation (${theme})`)
    assert.deepEqual(seen.errors, [], `no error or warning in the console (${theme})`)
    assert.deepEqual(seen.requests.filter(url => !inFolder(url) && !url.startsWith('data:')), [], `no request outside the folder (${theme})`)
    console.log(`ok  all ${names.length} reference examples render under the policy, ${theme}`)
    tab.close()
  }

  // ── 3. The app in the tool's description, from a folder of its own ─────────
  {
    const { tab, seen, evaluate } = await open('guide/index.html', 'light')

    await settle(400)
    assert.match(await evaluate<string>('document.body.textContent'), /Shopping[\s\S]*Nothing yet\./)
    await evaluate('document.querySelector("input").focus()')
    await tab.send('Input.insertText', { text: 'Oat milk' })
    await settle()
    await tap(tab, evaluate, button('Add'))
    assert.match(await evaluate<string>('document.body.textContent'), /Oat milk/)
    assert.equal(await evaluate('document.querySelector("input[placeholder]").value'), '', 'the field is emptied')
    await tap(tab, evaluate, 'document.querySelector("input[type=checkbox]").closest("label")')
    assert.deepEqual(
      await evaluate('JSON.parse(window.__posted[window.__posted.length - 1]).params'),
      { key: 'items', value: [{ name: 'Oat milk', done: true }] },
      'what was added and ticked is what was stored'
    )
    await shot(tab, 'guide-light')
    assert.deepEqual(await evaluate('window.__violations'), [])
    assert.deepEqual(seen.errors, [])
    assert.deepEqual(seen.requests.filter(url => !inFolder(url)), [])
    console.log("ok  the example in app_create's description runs under the policy, from a folder, and stores what is added")
    tab.close()
  }

  // ── 4. The control: this run can see a violation ──────────────────────────
  {
    const { tab, seen, evaluate } = await open('control.html', 'light')

    await settle(600)

    const out = await evaluate<string>('document.getElementById("out").textContent')
    const violations = await evaluate<string[]>('window.__violations')

    assert.equal(out, 'eval refused, Function refused, worker refused, fetch refused')

    // No `worker-src` here: Chrome refuses a worker from a `file:` page on
    // its own account before the policy is asked, so the page sees the
    // refusal (above) and the policy reports nothing.
    for (const directive of ['script-src', 'frame-src', 'img-src', 'connect-src']) {
      assert.ok(violations.some(line => line.startsWith(directive)), `the control's ${directive} violation was seen: ${violations.join(' | ')}`)
    }

    assert.ok(seen.errors.length > 0, 'and the console reported it')
    console.log(`ok  the control page is refused eval, Function, a worker, a frame, an outside picture and an outside request (${violations.length} violations seen)`)
    tab.close()
  }
} catch (error) {
  failed = true
  console.error(error)
} finally {
  browser.kill()
  await new Promise(resolve => setTimeout(resolve, 300))
  rmSync(work, { recursive: true, force: true })
}

process.exit(failed ? 1 : 0)
