#!/usr/bin/env node
/**
 * Builds the UI runtime that the phone puts beside every app
 * (`docs/artifacts.md` §8.7).
 *
 *     node scripts/build-app-ui.mjs           write the files
 *     node scripts/build-app-ui.mjs --check   fail if the committed files are not what this would write
 *
 * Deliberately not an entry in package.json's `scripts`: that block is part
 * of the native fingerprint (`.github/workflows/eas-deploy.yml`), and a new
 * line there would cost a full native build for a script the build never
 * runs.
 *
 * What it writes, all of it committed so that neither the phone's build nor
 * the tests need to run this:
 *
 *   assets/app-ui/polyflow-ui-js.appui    one classic script: React, ReactDOM,
 *                                         @polyflowrobotics/ui-components, htm
 *   assets/app-ui/polyflow-ui-css.appui   the library's stylesheet, without its
 *                                         web-font import, plus scripts/app-ui/base.css
 *   assets/app-ui/THIRD_PARTY.md          whose code that is, and under what licence
 *   src/apps/ui-runtime.ts                names, sizes and hashes, for the phone to check
 *   host/polyflow_agents_push/ui_reference.py   what `app_ui_reference` answers
 *
 * The two built files carry the extension `.appui` so that Metro ships them
 * as assets instead of trying to compile them (`metro.config.js`).
 *
 * An app's page is under a policy that allows no `eval`, no workers and no
 * network (`src/apps/csp.ts`). This script holds the output to that: it
 * fails if the bundle would need any of them.
 */

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build, transform } from 'esbuild'

import { describeLibrary } from './app-ui/declarations.mjs'
import { GUIDE, REFERENCE, UNDOCUMENTED } from './app-ui/reference.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const check = process.argv.includes('--check')

const packageJson = name => JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8'))
const versionOf = name => packageJson(name).version

/** What is bundled by name. The library's own bundled dependencies are listed in THIRD_PARTY.md. */
const VERSIONS = {
  '@polyflowrobotics/ui-components': versionOf('@polyflowrobotics/ui-components'),
  react: versionOf('react'),
  'react-dom': versionOf('react-dom'),
  scheduler: versionOf('scheduler'),
  htm: versionOf('htm'),
  '@fortawesome/free-solid-svg-icons': versionOf('@fortawesome/free-solid-svg-icons')
}

/** The version an app sees as `PolyflowApp.version`: the library's, and a count of this runtime's own changes. */
const RUNTIME_REVISION = 1
const RUNTIME_VERSION = `${VERSIONS['@polyflowrobotics/ui-components']}-r${RUNTIME_REVISION}`

const fail = message => {
  console.error(`build-app-ui: ${message}`)
  process.exit(1)
}

const sha256 = text => createHash('sha256').update(text).digest('hex')

// ── The script ───────────────────────────────────────────────────────────────

const HEADER = [
  `polyflow-ui ${RUNTIME_VERSION}: the UI runtime for apps the agent builds (docs/artifacts.md §8.7).`,
  'Built by scripts/build-app-ui.mjs. Do not edit; edit scripts/app-ui/ and rebuild.',
  '',
  'Contains:',
  `  @polyflowrobotics/ui-components ${VERSIONS['@polyflowrobotics/ui-components']} (MIT), which itself bundles`,
  '    react-aria, react-aria-components, react-stately and @internationalized/* (Apache-2.0),',
  '    @tanstack/react-table (MIT), Font Awesome Free 6 svg-core and react-fontawesome (MIT)',
  '    and icons (CC BY 4.0), classnames, prop-types, react-is, object-assign and',
  '    use-sync-external-store (MIT)',
  `  react ${VERSIONS.react}, react-dom ${VERSIONS['react-dom']}, scheduler ${VERSIONS.scheduler} (MIT)`,
  `  htm ${VERSIONS.htm} (Apache-2.0)`,
  `  @fortawesome/free-solid-svg-icons ${VERSIONS['@fortawesome/free-solid-svg-icons']}, a chosen set (icons CC BY 4.0, code MIT)`,
  '',
  'Notices are in assets/app-ui/THIRD_PARTY.md and at the end of the script.'
]

const banner = (lines, open = '/*!', close = ' */') => `${open}\n${lines.map(line => ` * ${line}`.trimEnd()).join('\n')}\n${close}\n`

async function buildScript() {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['scripts/app-ui/entry.mjs'],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    // What both web views have had for years: no build of the phone app runs
    // on an engine older than this.
    target: 'es2020',
    minify: true,
    charset: 'ascii',
    legalComments: 'eof',
    define: {
      'process.env.NODE_ENV': '"production"',
      __APP_UI_VERSION__: JSON.stringify(RUNTIME_VERSION),
      __APP_UI_VERSIONS__: JSON.stringify(VERSIONS)
    },
    logLevel: 'warning'
  })

  const code = result.outputFiles[0].text

  // The page's policy has no 'unsafe-eval', no workers and no connections.
  // A bundle that reached for any of them would fail on the phone, late and
  // quietly; fail here instead.
  const forbidden = [
    [/\beval\s*\(/, 'eval()'],
    [/\bnew\s+Function\b/, 'new Function'],
    [/(?<![\w$.])Function\s*\(\s*["'`]/, 'Function("…")'],
    [/\bset(?:Timeout|Interval)\s*\(\s*["'`]/, 'a timer given a string'],
    [/\bnew\s+(?:Shared)?Worker\b/, 'a worker'],
    [/\bimportScripts\b/, 'importScripts'],
    [/\bimport\s*\(/, 'dynamic import()'],
    [/serviceWorker\s*\.\s*register/, 'a service worker'],
    [/\bnew\s+(?:WebSocket|EventSource|XMLHttpRequest)\b/, 'a network connection'],
    [/(?<![\w$.])fetch\s*\(/, 'fetch()'],
    [/sendBeacon/, 'sendBeacon']
  ]

  for (const [pattern, what] of forbidden) {
    const found = pattern.exec(code)

    if (found) fail(`the script uses ${what}, which an app's page may not: …${code.slice(Math.max(0, found.index - 60), found.index + 60)}…`)
  }

  return banner(HEADER) + code
}

// ── The stylesheet ───────────────────────────────────────────────────────────

async function buildStyles() {
  let library = readFileSync(join(root, 'node_modules/@polyflowrobotics/ui-components/style.css'), 'utf8')

  // The library imports Roboto from Google Fonts. An app has no network and
  // its policy would refuse the request; the import is dropped and
  // `base.css` names the fonts a phone already has.
  // The address is quoted and has semicolons in it, so the statement ends at
  // the first semicolon *after* the closing quote.
  const imports = library.match(/@import\s*(?:url\(\s*)?(?:"[^"]*"|'[^']*')[^;]*;/g) ?? []

  if (imports.length !== 1 || !/^@import\s*["']https:\/\/fonts\.googleapis\.com\//.test(imports[0])) {
    fail(`the library's stylesheet was expected to hold exactly one @import, of a Google font; found ${JSON.stringify(imports)}`)
  }

  library = library.replace(imports[0], '')

  // The library's stylesheet is its components' stylesheets end to end, and
  // each one opens with its own copy of the themes and densities under class
  // names made for that component alone (`._theme-dark_1ryxq_16`). The
  // library's code uses one set of those names and no page can know the
  // others, so the rest (half the file) are rules nothing can match. A rule is
  // cut only when every selector in it hangs on such a name and the name is
  // nowhere in the library's code.
  const code = readFileSync(join(root, 'node_modules/@polyflowrobotics/ui-components/index.mjs'), 'utf8')
  const unreachable = selector => {
    const scoped = selector.match(/\._((?:theme|density)-[a-z]+_[a-z0-9]+_\d+)/)

    return scoped !== null && !code.includes(scoped[1])
  }
  library = library.replace(/(?<=^|\}|\n)([^{}@]+)\{[^{}]*\}/g, (rule, selectors) => (selectors.split(',').every(unreachable) ? '' : rule))

  if (!/(?<![\w-])\.theme-dark,\.theme-dark \*\{/.test(library)) fail("the library's stylesheet no longer sets the dark theme on `.theme-dark` and all under it; read how it does now")

  const base = (await transform(readFileSync(join(root, 'scripts/app-ui/base.css'), 'utf8'), { loader: 'css', minify: true, charset: 'ascii', legalComments: 'none' })).code
  const css = `${library.trim()}\n${base.trim()}\n`

  // The library's half is taken as published, not re-minified; this only
  // asks a CSS parser whether what is left is still a stylesheet. Cutting a
  // statement out of the middle of one is the kind of edit that leaves it
  // not one, and a browser drops what it cannot parse without a word.
  const parsed = await transform(css, { loader: 'css', logLevel: 'silent' })

  if (parsed.warnings.length) fail(`the stylesheet does not parse cleanly: ${parsed.warnings.map(warning => warning.text).join('; ')}`)

  // Nothing fetched: no import left, and no url() that is not data carried in
  // the file itself. No font files either — `@font-face` would need one.
  if (/@import/i.test(css)) fail('the stylesheet still holds an @import')
  if (/@font-face/i.test(css)) fail('the stylesheet declares a @font-face, which needs a font file the app does not have')

  for (const [, target] of css.matchAll(/url\(\s*["']?([^"')]*)/gi)) {
    if (!/^data:/i.test(target)) fail(`the stylesheet refers to ${target.slice(0, 80)}, which an app's page cannot fetch`)
  }

  if (/expression\s*\(|javascript:/i.test(css)) fail('the stylesheet holds script')

  return banner(HEADER.slice(0, 2).concat('', `Styles of @polyflowrobotics/ui-components ${VERSIONS['@polyflowrobotics/ui-components']} (MIT), without its web-font import and its unreachable copies of the themes, and scripts/app-ui/base.css.`)) + css
}

// ── The licence note ─────────────────────────────────────────────────────────

function thirdParty() {
  const licence = name => {
    const value = packageJson(name).license

    if (typeof value !== 'string' || !value) fail(`${name} states no licence in its package.json`)

    return value
  }

  // The library states its licence and ships the text; its copyright line is
  // read from that text, so that what is said here is what it says.
  const libraryLicence = readFileSync(join(root, 'node_modules/@polyflowrobotics/ui-components/LICENSE'), 'utf8')
  const libraryCopyright = /^Copyright \(c\) (.+)$/m.exec(libraryLicence)?.[1].trim()

  if (!/^MIT License\b/.test(libraryLicence) || !libraryCopyright) fail('the LICENSE of @polyflowrobotics/ui-components is not the MIT text with a copyright line; update THIRD_PARTY')

  const expected = { '@polyflowrobotics/ui-components': 'MIT', react: 'MIT', 'react-dom': 'MIT', scheduler: 'MIT', htm: 'Apache-2.0', '@fortawesome/free-solid-svg-icons': '(CC-BY-4.0 AND MIT)' }

  for (const [name, wanted] of Object.entries(expected)) {
    if (licence(name) !== wanted) fail(`${name} states the licence ${licence(name)}, not ${wanted}; update THIRD_PARTY`)
  }

  return `# Third-party code in the app UI runtime

\`polyflow-ui-js.appui\` and \`polyflow-ui-css.appui\` in this folder are built by
\`scripts/build-app-ui.mjs\` and shipped inside the phone app, which copies them
beside every app the agent builds as \`polyflow-ui.js\` and \`polyflow-ui.css\`
(\`docs/artifacts.md\` §8.7). This file is written by the same script.

## Bundled by name

| Package | Version | Licence | Copyright |
|---|---|---|---|
| @polyflowrobotics/ui-components | ${VERSIONS['@polyflowrobotics/ui-components']} | MIT | ${libraryCopyright} |
| react | ${VERSIONS.react} | MIT | Meta Platforms, Inc. and affiliates |
| react-dom | ${VERSIONS['react-dom']} | MIT | Meta Platforms, Inc. and affiliates |
| scheduler | ${VERSIONS.scheduler} | MIT | Meta Platforms, Inc. and affiliates |
| htm | ${VERSIONS.htm} | Apache-2.0 | Google Inc. |
| @fortawesome/free-solid-svg-icons (the icons named in \`scripts/app-ui/icons.mjs\`) | ${VERSIONS['@fortawesome/free-solid-svg-icons']} | icons CC BY 4.0, code MIT | Fonticons, Inc. |

\`@polyflowrobotics/ui-components\` states its licence in its \`package.json\`
and carries the text in its \`LICENSE\` file, which is where the copyright
line above is read from.

## Bundled inside @polyflowrobotics/ui-components

The package is published as one pre-built file with its dependencies inside
it, and does not record their versions. What is in it was read from the file
itself (its licence comments and its code), not from a manifest:

| Code | Licence | Copyright |
|---|---|---|
| react-aria, react-aria-components, react-stately, @react-aria/\\*, @react-stately/\\*, @react-types/\\*, @internationalized/\\* | Apache-2.0 | Adobe |
| @tanstack/react-table, @tanstack/table-core | MIT | TanStack |
| @fortawesome/fontawesome-svg-core, @fortawesome/react-fontawesome | MIT | Fonticons, Inc. |
| Font Awesome Free 6 icons (the few the components draw) | CC BY 4.0 | Fonticons, Inc. |
| classnames | MIT | Jed Watson |
| prop-types, react-is, use-sync-external-store | MIT | Meta Platforms, Inc. and affiliates |
| object-assign | MIT | Sindre Sorhus |

## Notices

The licence comments that these packages carry are kept at the end of
\`polyflow-ui-js.appui\`.

Font Awesome Free icons are licensed under CC BY 4.0
(https://creativecommons.org/licenses/by/4.0/); see
https://fontawesome.com/license/free. The icons are used unmodified.

The full texts: MIT, https://opensource.org/license/mit ; Apache-2.0,
https://www.apache.org/licenses/LICENSE-2.0 . htm and the Adobe packages are
used unmodified, as published, and carry no NOTICE file.
`
}

// ── The stamp the phone checks, and the reference the agent reads ────────────

const FILES = { script: 'polyflow-ui.js', styles: 'polyflow-ui.css' }

function stamp(script, styles) {
  const entry = (name, text) => `{ name: '${name}', size: ${Buffer.byteLength(text)}, sha256: '${sha256(text)}' }`

  return `/**
 * The UI runtime the phone puts beside every app (\`docs/artifacts.md\` §8.7):
 * what its two files are called in an app's folder, and what their bytes
 * must be. Written by \`scripts/build-app-ui.mjs\` — do not edit; rebuild.
 *
 * The bytes themselves are \`assets/app-ui/*.appui\`, which only
 * \`platform/app-ui.ts\` loads, and only when an app is opened. This file is
 * the part that is cheap to import anywhere.
 */

export const APP_UI_VERSION = '${RUNTIME_VERSION}'

/** What is in the runtime, by package. */
export const APP_UI_VERSIONS: Readonly<Record<string, string>> = ${JSON.stringify(VERSIONS, null, 2).replace(/"/g, "'")}

export interface AppUiFile {
  /** The name in an app's folder. Reserved: no file of an app's own may have it. */
  name: string
  size: number
  sha256: string
}

export const APP_UI_SCRIPT: AppUiFile = ${entry(FILES.script, script)}
export const APP_UI_STYLES: AppUiFile = ${entry(FILES.styles, styles)}
`
}

function pythonReference(library) {
  const components = {}

  for (const [name, doc] of Object.entries(REFERENCE)) {
    const declared = library.components[name]

    if (!declared) fail(`reference.mjs documents ${name}, which ${'@polyflowrobotics/ui-components'} ${VERSIONS['@polyflowrobotics/ui-components']} does not export`)

    const own = declared ? declared.props : {}

    for (const prop of Object.keys(doc.props ?? {})) {
      if (!(prop in own) && !(doc.inherited ?? []).includes(prop)) fail(`reference.mjs documents ${name}.${prop}, which is neither in the published declarations nor listed as inherited`)
    }

    for (const prop of doc.omit ?? []) {
      if (!(prop in own)) fail(`reference.mjs omits ${name}.${prop}, which the published declarations do not have`)
    }

    const props = {}

    for (const [prop, declaredProp] of Object.entries(own)) {
      if ((doc.omit ?? []).includes(prop)) continue

      props[prop] = { type: declaredProp.type, ...(declaredProp.optional ? {} : { required: true }), ...(doc.props?.[prop] ? { note: doc.props[prop] } : {}) }
    }

    for (const prop of doc.inherited ?? []) {
      if (prop in props) continue
      if (!doc.props?.[prop]) fail(`reference.mjs lists ${name}.${prop} as inherited without saying what it is`)

      props[prop] = { note: doc.props[prop] }
    }

    components[name] = { summary: doc.summary, props, example: doc.example.trim(), ...(doc.notes ? { notes: doc.notes } : {}) }
  }

  for (const name of Object.keys(library.components)) {
    if (!(name in REFERENCE) && !(name in UNDOCUMENTED)) fail(`${name} is exported by the library and is neither documented nor listed as left out in reference.mjs`)
  }

  for (const name of Object.keys(UNDOCUMENTED)) {
    if (!(name in library.components)) fail(`reference.mjs leaves out ${name}, which the library does not export`)
  }

  const data = {
    version: RUNTIME_VERSION,
    library: `@polyflowrobotics/ui-components ${VERSIONS['@polyflowrobotics/ui-components']}`,
    guide: GUIDE,
    enums: library.enums,
    icons: Object.keys(requireIcons()).sort(),
    components,
    leftOut: UNDOCUMENTED
  }

  // JSON inside a raw string: every backslash and quote survives as written,
  // and the module holds data, not code. `'''` cannot occur in JSON.stringify
  // output that has had its apostrophes escaped.
  const json = JSON.stringify(data, null, 1).replace(/'/g, '\\u0027')

  return `"""What \`app_ui_reference\` answers: the UI runtime's components, as published.

Written by \`scripts/build-app-ui.mjs\` from the type declarations of
${data.library} and from \`scripts/app-ui/reference.mjs\` — do not edit;
rebuild. Every example here is rendered by \`__tests__/unit/app-ui-runtime.test.ts\`
against the built runtime.
"""

import json

REFERENCE = json.loads(r'''${json}''')
`
}

function requireIcons() {
  const source = readFileSync(join(root, 'scripts/app-ui/icons.mjs'), 'utf8')

  return Object.fromEntries([...source.matchAll(/^export \{ fa\w+ as (\w+) \}/gm)].map(match => [match[1], true]))
}

// ── Write, or compare ────────────────────────────────────────────────────────

const script = await buildScript()
const styles = await buildStyles()
const library = describeLibrary(join(root, 'node_modules/@polyflowrobotics/ui-components'))

const outputs = {
  'assets/app-ui/polyflow-ui-js.appui': script,
  'assets/app-ui/polyflow-ui-css.appui': styles,
  'assets/app-ui/THIRD_PARTY.md': thirdParty(),
  'src/apps/ui-runtime.ts': stamp(script, styles),
  'host/polyflow_agents_push/ui_reference.py': pythonReference(library)
}

let stale = 0

for (const [path, text] of Object.entries(outputs)) {
  const target = join(root, path)

  if (check) {
    if (!existsSync(target) || readFileSync(target, 'utf8') !== text) {
      console.error(`build-app-ui: ${path} is not what this build writes. Run: node scripts/build-app-ui.mjs`)
      stale += 1
    }

    continue
  }

  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
  console.log(`${path}  ${Buffer.byteLength(text).toLocaleString('en-US')} bytes`)
}

if (stale) process.exit(1)
if (check) console.log(`build-app-ui: the committed runtime is ${RUNTIME_VERSION}, as built`)
