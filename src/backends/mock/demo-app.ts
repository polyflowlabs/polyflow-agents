/**
 * The demo agent's one app (`docs/artifacts.md` §8).
 *
 * Small, but it uses every part of the bridge — stored values, a question to
 * the agent, the theme, close — and asks for one outside domain, so the
 * runner, the permission sheet and the policy can all be seen without a
 * host. It is built on the UI runtime the phone puts beside every app
 * (§8.7), so the look the agent's apps are meant to have can be seen too.
 * Kept apart from the backend, and free of anything native, so the tests can
 * hold it to the same rules a real app is held to.
 */

import { sha256 } from 'js-sha256'

import type { AppManifest } from '@/domain'

export const DEMO_APP_ID = 'mock-app-tally'

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Tally</title>
<link rel="stylesheet" href="polyflow-ui.css">
<link rel="stylesheet" href="style.css">
</head>
<body>
<div id="root"></div>
<script src="polyflow-ui.js"></script>
<script src="app.js"></script>
</body>
</html>
`

// Only what the runtime has no component for: the number itself. Colours come
// from the runtime's variables, so the page follows the phone's theme.
const STYLE_CSS = `.count { font-size: 96px; font-weight: 700; line-height: 1.1; text-align: center; padding: 8px 0; font-variant-numeric: tabular-nums; color: var(--fontColor); }
.answer { margin: 0; min-height: 20px; font-size: 14px; line-height: 1.45; white-space: pre-wrap; color: var(--fontColorMuted); }
`

// Written the way the agent is told to write one (`app_ui_reference`): no
// build step, the `html` tagged template in place of JSX, and the count kept
// on the host by `PolyflowApp.useStored`.
const APP_JS = `const { Button, Card, Pill, SegmentedToggle } = PolyflowUI;

const STEPS = [
  { value: 1, label: 'By 1' },
  { value: 5, label: 'By 5' },
  { value: 10, label: 'By 10' }
];

function App() {
  const [count, setCount, ready] = PolyflowApp.useStored('count', 0);
  const [step, setStep] = PolyflowApp.useStored('step', 1);
  const [answer, setAnswer] = React.useState('');
  const [outside, setOutside] = React.useState('');
  const toast = PolyflowApp.useToast();
  const theme = PolyflowApp.useTheme();

  function ask() {
    setAnswer('Asking…');
    polyflow.ask('In one short sentence, say something interesting about the number ' + count + '.').then(
      text => setAnswer(text),
      error => setAnswer(error.message)
    );
  }

  function weather() {
    setOutside('Fetching…');
    fetch('https://api.open-meteo.com/v1/forecast?latitude=51.5&longitude=-0.12&current=temperature_2m')
      .then(response => response.json())
      .then(
        data => setOutside('London is ' + data.current.temperature_2m + '°C. You allowed api.open-meteo.com.'),
        () => setOutside('Blocked or unreachable. The app may only reach an address you allowed.')
      );
  }

  return html\`
    <main class="pf-page">
      <div class="pf-row">
        <div class="pf-title pf-grow">Tally</div>
        <\${Pill} variant=\${theme === 'dark' ? 'secondary' : 'primary'}>\${theme}<//>
      </div>
      <p class="pf-muted">A count the host keeps for you, so it is here on every device.</p>

      <\${Card} className="" gap=\${12}>
        <div class="count" id="count" aria-live="polite">\${ready ? count : '–'}</div>
        <div class="pf-row">
          <\${Button} className="pf-grow" aria-label="Fewer" onPress=\${() => setCount(count - step)}>−\${step}<//>
          <\${Button} className="pf-grow" variant="primary" aria-label="More" onPress=\${() => setCount(count + step)}>+\${step}<//>
        </div>
        <\${SegmentedToggle} aria-label="Step" options=\${STEPS} value=\${step} onChange=\${setStep} />
      <//>

      <\${Button} variant="secondary" onPress=\${ask}>Ask the agent about this number<//>
      <p class="answer" id="answer">\${answer}</p>

      <\${Button} onPress=\${weather}>Try an outside address<//>
      <p class="answer" id="outside">\${outside}</p>

      <div class="pf-row">
        <\${Button} className="pf-grow" variant="transparent" onPress=\${() => { setCount(0); toast({ title: 'Back to zero', variant: 'success' }); }}>Reset<//>
        <\${Button} className="pf-grow" variant="transparent" onPress=\${() => polyflow.close()}>Close<//>
      </div>
    </main>\`;
}

PolyflowApp.mount(App);
`

/** The demo app's files, by path. */
export const DEMO_APP_FILES: Readonly<Record<string, string>> = {
  'index.html': INDEX_HTML,
  'style.css': STYLE_CSS,
  'app.js': APP_JS
}

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

/**
 * How a question from an app begins (`askPrompt` in `apps/bridge.ts`). The
 * demo agent reads it to answer an app in a sentence rather than with its
 * scripted turn about a storage pool.
 */
export const APP_QUESTION_MARK = '[This message was sent by the app'

/** One file's bytes, or undefined when the demo app has no such file. */
export function demoAppFile(path: string): Uint8Array | undefined {
  return Object.prototype.hasOwnProperty.call(DEMO_APP_FILES, path) ? bytesOf(DEMO_APP_FILES[path]!) : undefined
}

/** The manifest as a host would send it: sizes and hashes computed from the files themselves. */
export function demoAppManifest(now: number): AppManifest {
  return {
    id: DEMO_APP_ID,
    name: 'Tally',
    description: 'A count kept on the host, with a question for the agent.',
    entry: 'index.html',
    files: Object.keys(DEMO_APP_FILES)
      .sort()
      .map(path => {
        const bytes = bytesOf(DEMO_APP_FILES[path]!)

        return { path, size: bytes.length, sha256: sha256(bytes) }
      }),
    domains: ['api.open-meteo.com'],
    version: 1,
    builtByPrimaryAgent: true,
    createdAt: now - 26 * 60_000,
    updatedAt: now - 26 * 60_000
  }
}
