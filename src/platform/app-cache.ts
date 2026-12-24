/**
 * This device's copy of an app's files (`docs/artifacts.md` §8.3).
 *
 * An app runs from a folder on the phone, never from the host: a page loaded
 * from the host would be a page on the host's origin, with the host's
 * cookies one `fetch` away. So the files are downloaded through the backend
 * (which carries the credentials the web view must never see), checked, and
 * written here; the web view is then pointed at the folder and given nothing
 * else.
 *
 * Two layers, both under the cache directory:
 *
 * - **Blobs**, named by their sha256. What was downloaded, exactly, after
 *   its size and hash were checked against the manifest. Shared between
 *   versions of one app, so an update fetches only what changed.
 * - **A run folder** per id and version, rebuilt from the blobs on every
 *   open. Rebuilt because what goes in it depends on what the person has
 *   allowed: every page is written with the policy for *today's* grants at
 *   its very top. Nothing a previous run left there survives.
 *
 * Beside the app's own files go the two of the UI runtime (§8.7), under
 * names no file of the app's may have. They come from this build, not from
 * the host.
 *
 * Nothing here trusts the manifest's paths: `parseAppManifest` has already
 * refused any that are not plain relative paths of known types, and this
 * file checks again before it joins one to a folder.
 */

import { Directory, File, Paths } from 'expo-file-system'
import { sha256 } from 'js-sha256'

import { withAppCsp, isInertSvg } from '@/apps/csp'
import { isReservedAppPath, usesAppUi } from '@/apps/ui'
import { APP_UI_SCRIPT, APP_UI_STYLES } from '@/apps/ui-runtime'
import { decodeUtf8 } from '@/apps/utf8'
import { loadAppUi } from './app-ui'
import { appFileExtension, isAppPath, MAX_APP_BYTES, MAX_APP_FILE_BYTES, MAX_APP_FILES, type AppFile, type AppManifest, type ArtifactBytes } from '@/domain'

const ROOT = 'polyflow-apps'

/** One path segment, and nothing that could climb out of the cache directory. */
function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 80) || 'x'
}

function agentDirectory(agentId: string): Directory {
  return new Directory(Paths.cache, ROOT, safeSegment(agentId))
}

function blobDirectory(agentId: string, appId: string): Directory {
  return new Directory(agentDirectory(agentId), `${safeSegment(appId)}-blobs`)
}

const versionName = (appId: string, version: number) => `${safeSegment(appId)}-v${version}`

function ensure(directory: Directory): void {
  if (!directory.exists) directory.create({ intermediates: true, idempotent: true })
}

export interface PreparedApp {
  /** `file://…/run/<entry>` — what the web view loads. */
  entryUri: string
  /** `file://…/run/` — the one folder the web view is given to read (iOS). */
  rootUri: string
  /** The tail that marks this run's pages; see `AppNavigationRules.rootMarker`. */
  rootMarker: string
  /** Files left out, with why. Shown nowhere a page can see; the screen may say so. */
  skipped: { path: string; reason: string }[]
}

export interface PrepareAppOptions {
  agentId: string
  manifest: AppManifest
  /** The policy every page is written with (`buildAppCsp`). */
  csp: string
  /** One file's bytes from the host, at this manifest's version. */
  read: (path: string) => Promise<ArtifactBytes>
}

/** The checked bytes of one file: from the blob folder, or downloaded into it. */
async function blobFor(directory: Directory, file: AppFile, read: PrepareAppOptions['read']): Promise<File> {
  if (!/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error(`${file.path} has no usable hash.`)

  const blob = new File(directory, file.sha256)

  if (blob.exists) {
    // A blob is only ever moved into place after its hash was checked, so
    // its name is its proof. The size is a cheap guard against a write the
    // OS cut short.
    if (blob.size === file.size) return blob

    blob.delete()
  }

  const { bytes } = await read(file.path)

  if (bytes.byteLength !== file.size || bytes.byteLength > MAX_APP_FILE_BYTES) {
    throw new Error(`${file.path} is not the size the app's manifest says.`)
  }

  if (sha256(bytes) !== file.sha256) throw new Error(`${file.path} does not match the app's manifest.`)

  const part = new File(directory, `${file.sha256}.part`)

  if (part.exists) part.delete()

  // The synchronous forms: the plain ones return promises in this SDK, and
  // a write that has not landed is a file the next line cannot move.
  part.writeSync(bytes)
  part.moveSync(blob)

  return blob
}

/**
 * Download what is missing, and lay the app out to run.
 *
 * Throws when a file cannot be had or does not match its hash: an app with
 * a file that is not the one the agent stored is not run at all, rather
 * than run without it.
 */
export function prepareApp(options: PrepareAppOptions): Promise<PreparedApp> {
  // One at a time, whichever app. Two layings-out of one folder — a reload
  // pressed while the first is still downloading — would each delete what
  // the other had written.
  const next = queue.then(() => layOut(options))

  queue = next.catch(() => undefined)

  return next
}

let queue: Promise<unknown> = Promise.resolve()

async function layOut({ agentId, manifest, csp, read }: PrepareAppOptions): Promise<PreparedApp> {
  const files = manifest.files

  if (files.length === 0 || files.length > MAX_APP_FILES) throw new Error('This app has no files this phone can run.')
  if (files.reduce((total, file) => total + file.size, 0) > MAX_APP_BYTES) throw new Error('This app is larger than an app may be.')
  if (!files.some(file => file.path === manifest.entry) || appFileExtension(manifest.entry) !== 'html') throw new Error('This app has no page to open.')

  const blobs = blobDirectory(agentId, manifest.id)

  ensure(blobs)

  const fetched: { file: AppFile; blob: File }[] = []

  // One at a time. An app is at most 64 small files, and a host that is one
  // person's own machine is not helped by 64 requests at once.
  for (const file of files) {
    if (!isAppPath(file.path)) throw new Error('This app names a file this phone will not write.')
    // Not fetched at all: the name belongs to the runtime, written below.
    if (isReservedAppPath(file.path)) continue

    fetched.push({ file, blob: await blobFor(blobs, file, read) })
  }

  const version = new Directory(agentDirectory(agentId), versionName(manifest.id, manifest.version))
  const run = new Directory(version, 'run')

  if (run.exists) run.delete()

  ensure(run)

  const skipped: PreparedApp['skipped'] = files.filter(file => isReservedAppPath(file.path)).map(file => ({ path: file.path, reason: "a name kept for the phone's own UI files" }))
  let needsUi = false

  for (const { file, blob } of fetched) {
    const target = new File(run, ...file.path.split('/'))

    ensure(target.parentDirectory)

    const extension = appFileExtension(file.path)

    if (extension === 'html') {
      const text = decodeUtf8(await blob.bytes())

      if (text === null) {
        if (file.path === manifest.entry) throw new Error("This app's first page is not readable text.")

        skipped.push({ path: file.path, reason: 'not UTF-8 text' })
        continue
      }

      needsUi ||= usesAppUi(text)
      target.writeSync(withAppCsp(text, csp))
    } else if (extension === 'svg') {
      // A picture that carries script is a page, and a page that never had
      // the policy written into it. Only inert pictures are laid out.
      if (!isInertSvg(await blob.bytes())) {
        skipped.push({ path: file.path, reason: 'an SVG with script or outside references' })
        continue
      }

      blob.copySync(target)
    } else {
      blob.copySync(target)
    }
  }

  // The UI runtime, last, so nothing laid out above can be where it goes.
  // An app that does not link it runs without it; one that does is not run
  // half-drawn.
  try {
    const ui = await loadAppUi()

    ui.script.copySync(new File(run, APP_UI_SCRIPT.name))
    ui.styles.copySync(new File(run, APP_UI_STYLES.name))
  } catch {
    if (needsUi) throw new Error('This app needs the Polyflow UI files, which could not be loaded. Check the connection and reload.')

    skipped.push({ path: APP_UI_SCRIPT.name, reason: 'the UI files could not be loaded' })
  }

  forgetOtherVersions(agentId, manifest, new Set(files.map(file => file.sha256)))

  const rootUri = run.uri.endsWith('/') ? run.uri : `${run.uri}/`

  return {
    entryUri: `${rootUri}${manifest.entry}`,
    rootUri,
    rootMarker: `/${ROOT}/${safeSegment(agentId)}/${versionName(manifest.id, manifest.version)}/run/`,
    skipped
  }
}

/** Drop the run folders of other versions, and the blobs this version does not use. Best effort. */
function forgetOtherVersions(agentId: string, manifest: AppManifest, wanted: ReadonlySet<string>): void {
  try {
    const prefix = `${safeSegment(manifest.id)}-v`
    const keep = versionName(manifest.id, manifest.version)

    for (const entry of agentDirectory(agentId).list()) {
      if (entry instanceof Directory && entry.name.startsWith(prefix) && entry.name !== keep) entry.delete()
    }

    for (const entry of blobDirectory(agentId, manifest.id).list()) {
      if (entry instanceof File && !wanted.has(entry.name)) entry.delete()
    }
  } catch {
    // Left for the OS, which clears the cache directory when it wants room.
  }
}

/** Remove everything this device holds of one app — when it is deleted. Best effort. */
export function deleteAppCache(agentId: string, appId: string): void {
  try {
    const directory = agentDirectory(agentId)

    if (!directory.exists) return

    const prefix = `${safeSegment(appId)}-`

    for (const entry of directory.list()) {
      if (entry instanceof Directory && (entry.name.startsWith(`${prefix}v`) || entry.name === `${prefix}blobs`)) entry.delete()
    }
  } catch {
    // Nothing a person can act on; the cache directory is the OS's to clear.
  }
}
