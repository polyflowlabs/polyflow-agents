/**
 * This device's copy of the UI runtime (`docs/artifacts.md` §8.7).
 *
 * The runtime is two files in the app's bundle (`assets/app-ui/*.appui`):
 * assets, so they are in a store build, in an update and on a development
 * server alike, and are not part of the JavaScript that starts the app.
 * Nothing here runs until an app is opened; the `require`s that name the
 * assets are inside the function for that reason.
 *
 * Once fetched, each file is checked against the hash this build was made
 * with (`apps/ui-runtime.ts`) and kept under that hash, so the check is paid
 * once and the name is the proof afterwards — the same bargain as an app's
 * own blobs in `app-cache.ts`.
 */

import { Asset } from 'expo-asset'
import { Directory, File, Paths } from 'expo-file-system'
import { sha256 } from 'js-sha256'

import { APP_UI_SCRIPT, APP_UI_STYLES, type AppUiFile } from '@/apps/ui-runtime'

export interface AppUiFiles {
  script: File
  styles: File
}

/** Under the apps' cache folder, with a name no agent's folder can have: those never start with a dot. */
function directory(): Directory {
  return new Directory(Paths.cache, 'polyflow-apps', '.ui')
}

async function checked(into: Directory, file: AppUiFile, load: () => number): Promise<File> {
  const kept = new File(into, file.sha256)

  if (kept.exists) {
    if (kept.size === file.size) return kept

    kept.delete()
  }

  const asset = Asset.fromModule(load())

  await asset.downloadAsync()

  if (!asset.localUri) throw new Error('The UI files are not in this build.')

  const bytes = await new File(asset.localUri).bytes()

  if (bytes.byteLength !== file.size || sha256(bytes) !== file.sha256) throw new Error('The UI files are not the ones this build was made with.')

  const part = new File(into, `${file.sha256}.part`)

  if (part.exists) part.delete()

  part.writeSync(bytes)
  part.moveSync(kept)

  return kept
}

/**
 * The runtime's two files, checked, ready to be copied beside an app.
 *
 * Throws when they cannot be had; the caller decides whether the app can run
 * without them. Called from inside `prepareApp`'s queue, so never twice at
 * once.
 */
export async function loadAppUi(): Promise<AppUiFiles> {
  const into = directory()

  if (!into.exists) into.create({ intermediates: true, idempotent: true })

  // `require`, and in here: an asset is named to Metro this way, and naming
  // it where an app is opened keeps it out of everything that is not.
  /* eslint-disable @typescript-eslint/no-require-imports */
  const files = {
    // Names of their own, not one name with two extensions: Android keeps an
    // asset under its name alone.
    script: await checked(into, APP_UI_SCRIPT, () => require('../../assets/app-ui/polyflow-ui-js.appui') as number),
    styles: await checked(into, APP_UI_STYLES, () => require('../../assets/app-ui/polyflow-ui-css.appui') as number)
  }
  /* eslint-enable @typescript-eslint/no-require-imports */

  try {
    // An earlier build's runtime is of no use to this one.
    for (const entry of into.list()) {
      if (entry instanceof File && entry.name !== APP_UI_SCRIPT.sha256 && entry.name !== APP_UI_STYLES.sha256) entry.delete()
    }
  } catch {
    // Left for the OS, which clears the cache directory when it wants room.
  }

  return files
}
