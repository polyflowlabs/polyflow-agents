/**
 * The UI runtime the phone puts beside every app (`docs/artifacts.md` §8.7):
 * what its two files are called in an app's folder, and what their bytes
 * must be. Written by `scripts/build-app-ui.mjs` — do not edit; rebuild.
 *
 * The bytes themselves are `assets/app-ui/*.appui`, which only
 * `platform/app-ui.ts` loads, and only when an app is opened. This file is
 * the part that is cheap to import anywhere.
 */

export const APP_UI_VERSION = '0.1.0-r1'

/** What is in the runtime, by package. */
export const APP_UI_VERSIONS: Readonly<Record<string, string>> = {
  '@polyflowrobotics/ui-components': '0.1.0',
  'react': '19.3.0',
  'react-dom': '19.3.0',
  'scheduler': '0.26.0',
  'htm': '3.1.1',
  '@fortawesome/free-solid-svg-icons': '6.7.2'
}

export interface AppUiFile {
  /** The name in an app's folder. Reserved: no file of an app's own may have it. */
  name: string
  size: number
  sha256: string
}

export const APP_UI_SCRIPT: AppUiFile = { name: 'polyflow-ui.js', size: 1051932, sha256: '362064be709c1c0eeffbe951a652b4ca46d6c71068e88b47512f1f2acfff9219' }
export const APP_UI_STYLES: AppUiFile = { name: 'polyflow-ui.css', size: 78172, sha256: 'a92f480d1a45b1ae11128faf3d7afb6c57a46265cca876e6e89187aaab9bbe0c' }
