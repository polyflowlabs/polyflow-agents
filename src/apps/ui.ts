/**
 * The names the UI runtime has in an app's folder (`docs/artifacts.md` §8.7).
 *
 * The phone writes `polyflow-ui.js` and `polyflow-ui.css` beside every app.
 * They are the phone's files, so an app may not bring its own under those
 * names: a page that links `polyflow-ui.js` gets the runtime this build
 * shipped and checked, never something the agent wrote in its place. The
 * host refuses such a file when the agent builds (`apps.py`); this is the
 * phone's own check, since the host is where the agent lives.
 */

import { APP_UI_SCRIPT, APP_UI_STYLES } from './ui-runtime'

/** Lower case: a phone's disk may not tell `Polyflow-UI.js` from `polyflow-ui.js`. */
export const APP_UI_RESERVED: readonly string[] = [APP_UI_SCRIPT.name, APP_UI_STYLES.name]

/**
 * Whether a path of an app's own would land on one of the runtime's files.
 *
 * The first segment is what matters: `polyflow-ui.js` itself, and also
 * `polyflow-ui.js/anything`, which would put a folder where the file goes.
 */
export function isReservedAppPath(path: string): boolean {
  return APP_UI_RESERVED.includes(path.split('/')[0]!.toLowerCase())
}

/** Whether a page links the runtime, so that it cannot run without it. */
export function usesAppUi(html: string): boolean {
  return APP_UI_RESERVED.some(name => html.includes(name))
}
