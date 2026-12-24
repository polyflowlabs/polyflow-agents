/**
 * The demo agent's one app (`docs/artifacts.md` §8).
 *
 * Small, but it uses every part of the bridge — stored values, a question to
 * the agent, the theme, close — and asks for one outside domain, so the
 * runner, the permission sheet and the policy can all be seen without a
 * host. Kept apart from the backend, and free of anything native, so the
 * tests can hold it to the same rules a real app is held to.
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
<link rel="stylesheet" href="style.css">
</head>
<body>
<main>
  <h1>Tally</h1>
  <p class="hint">A count the host keeps for you, so it is here on every device.</p>
  <div class="count" id="count" aria-live="polite">–</div>
  <div class="row">
    <button id="minus" aria-label="One fewer">−</button>
    <button id="plus" aria-label="One more">+</button>
  </div>
  <button id="ask" class="wide">Ask the agent about this number</button>
  <p id="answer" class="answer"></p>
  <button id="weather" class="wide quiet">Try an outside address</button>
  <p id="outside" class="answer"></p>
  <button id="close" class="wide quiet">Close</button>
</main>
<script src="app.js"></script>
</body>
</html>
`

const STYLE_CSS = `:root { color-scheme: light dark; --bg: #fafafa; --fg: #111827; --muted: #6b7280; --card: #ffffff; --line: #e5e7eb; --accent: #4f46e5; }
:root[data-theme="dark"] { --bg: #0b0f19; --fg: #f3f4f6; --muted: #9ca3af; --card: #151b2b; --line: #263043; --accent: #818cf8; }
* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, sans-serif; background: var(--bg); color: var(--fg); }
main { max-width: 420px; margin: 0 auto; padding: 28px 20px 40px; display: flex; flex-direction: column; gap: 14px; }
h1 { margin: 0; font-size: 24px; }
.hint { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.4; }
.count { font-size: 96px; font-weight: 700; text-align: center; padding: 12px 0; font-variant-numeric: tabular-nums; }
.row { display: flex; gap: 12px; }
button { flex: 1; min-height: 56px; font-size: 26px; border-radius: 14px; border: 1px solid var(--line); background: var(--card); color: var(--fg); }
button:active { opacity: 0.6; }
.wide { font-size: 16px; background: var(--accent); color: #ffffff; border-color: transparent; }
.quiet { background: transparent; color: var(--muted); border-color: var(--line); }
.answer { margin: 0; min-height: 20px; color: var(--muted); font-size: 14px; line-height: 1.45; white-space: pre-wrap; }
`

const APP_JS = `(function () {
  var count = 0;
  var shown = document.getElementById('count');
  var answer = document.getElementById('answer');
  var outside = document.getElementById('outside');

  function draw() { shown.textContent = String(count); }
  function save() { polyflow.storage.set('count', count).catch(function (error) { answer.textContent = error.message; }); }

  polyflow.app.info().then(function (info) {
    document.documentElement.setAttribute('data-theme', info.theme);
  });

  polyflow.storage.get('count').then(function (value) {
    count = typeof value === 'number' ? value : 0;
    draw();
  }, function (error) { shown.textContent = '?'; answer.textContent = error.message; });

  document.getElementById('plus').onclick = function () { count += 1; draw(); save(); };
  document.getElementById('minus').onclick = function () { count -= 1; draw(); save(); };

  document.getElementById('ask').onclick = function () {
    answer.textContent = 'Asking…';
    polyflow.ask('In one short sentence, say something interesting about the number ' + count + '.').then(
      function (text) { answer.textContent = text; },
      function (error) { answer.textContent = error.message; }
    );
  };

  document.getElementById('weather').onclick = function () {
    outside.textContent = 'Fetching…';
    fetch('https://api.open-meteo.com/v1/forecast?latitude=51.5&longitude=-0.12&current=temperature_2m')
      .then(function (response) { return response.json(); })
      .then(
        function (data) { outside.textContent = 'London is ' + data.current.temperature_2m + '°C. You allowed api.open-meteo.com.'; },
        function () { outside.textContent = 'Blocked or unreachable. The app may only reach an address you allowed.'; }
      );
  };

  document.getElementById('close').onclick = function () { polyflow.close(); };
})();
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
