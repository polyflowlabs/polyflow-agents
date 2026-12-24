/**
 * The UI runtime the phone puts beside every app (`docs/artifacts.md` §8.7):
 * what its two files are called in an app's folder, and what their bytes
 * must be. Written by `scripts/build-app-ui.mjs` — do not edit; rebuild.
 *
 * The bytes themselves are `assets/app-ui/*.appui`, which only
 * `platform/app-ui.ts` loads, and only when an app is opened. This file is
 * the part that is cheap to import anywhere.
 */

export const APP_UI_VERSION = '0.0.9-r1'

/** What is in the runtime, by package. */
export const APP_UI_VERSIONS: Readonly<Record<string, string>> = {
  '@polyflowrobotics/ui-components': '0.0.9',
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

export const APP_UI_SCRIPT: AppUiFile = { name: 'polyflow-ui.js', size: 1068206, sha256: '7eb7af8065b12195576a3e6c258d4581e9594b8bf4a7c8adacedec353a9a03b2' }
export const APP_UI_STYLES: AppUiFile = { name: 'polyflow-ui.css', size: 72701, sha256: 'd5d93d5e84312cd2093ab285442c7aab414d4d8971d728fa252f8d4bfb91fea2' }
