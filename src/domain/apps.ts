/**
 * An app's manifest as the phone accepts it (`docs/artifacts.md` §8.2).
 *
 * The host validated all of this before it kept the app. It is validated
 * again here because the manifest decides what is written to this phone's
 * disk and under what names, and a path that climbs out of the app's folder
 * is not something to learn about from a host that was wrong.
 *
 * In the domain, like `projects.ts`, because every backend that has apps
 * must hold them to the same rules — the Hermes mapping and the demo agent
 * both parse through here.
 */

import type { AppFile, AppManifest } from './models'

export const MAX_APP_FILES = 64
export const MAX_APP_FILE_BYTES = 512 * 1024
export const MAX_APP_BYTES = 2 * 1024 * 1024

const MAX_PATH_LENGTH = 100
const MAX_PATH_DEPTH = 6

/** The file types an app may hold. The same list the host holds (`apps.py`). */
const EXTENSIONS: ReadonlySet<string> = new Set([
  'html',
  'css',
  'js',
  'mjs',
  'json',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'txt',
  'md',
  'woff2',
  'wasm'
])

const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/
const SHA256 = /^[0-9a-f]{64}$/
const APP_ID = /^[A-Za-z0-9_-]{1,64}$/

export function appFileExtension(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')

  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

/**
 * Whether a path is one an app's file may have.
 *
 * Relative, forward slashes, plain segments that do not start with a dot,
 * a known extension. No `..`, no empty segment, no backslash, no drive or
 * scheme, nothing outside ASCII letters, digits, dot, dash and underscore —
 * which leaves nothing for a filesystem to read differently than this does.
 */
export function isAppPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_LENGTH) return false

  const segments = path.split('/')

  if (segments.length > MAX_PATH_DEPTH) return false
  if (!segments.every(segment => segment !== '.' && segment !== '..' && SEGMENT.test(segment))) return false

  return EXTENSIONS.has(appFileExtension(path))
}

/** Whether an app id can be a folder name and a path segment of a route. */
export function isAppId(id: unknown): id is string {
  return typeof id === 'string' && APP_ID.test(id)
}

function toFile(raw: unknown): AppFile | null {
  if (typeof raw !== 'object' || raw === null) return null

  const { path, size, sha256 } = raw as Record<string, unknown>

  if (!isAppPath(path)) return null
  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0 || size > MAX_APP_FILE_BYTES) return null
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return null

  return { path, size, sha256 }
}

/**
 * A manifest off the wire, or null when any part of it is not acceptable.
 *
 * All or nothing: an app with one bad file is not an app with that file
 * left out, because the pages that refer to it were written for the whole
 * set. The domains are passed through as given — what may be asked of the
 * person is `requestableDomains`' call, which also knows the host's address.
 *
 * `builtByPrimaryAgent` is the backend's to say; the wire's own word for
 * who built the app does not come through this seam.
 */
export function parseAppManifest(raw: unknown, builtByPrimaryAgent: boolean): AppManifest | null {
  if (typeof raw !== 'object' || raw === null) return null

  const row = raw as Record<string, unknown>

  if (!isAppId(row.id)) return null
  if (!Array.isArray(row.files) || row.files.length === 0 || row.files.length > MAX_APP_FILES) return null

  const files: AppFile[] = []
  const seen = new Set<string>()
  let total = 0

  for (const item of row.files) {
    const file = toFile(item)

    if (!file) return null

    // A phone's disk does not tell `App.js` from `app.js`.
    const key = file.path.toLowerCase()

    if (seen.has(key)) return null

    seen.add(key)
    total += file.size
    files.push(file)
  }

  if (total > MAX_APP_BYTES) return null

  // Nor can it hold a file and a folder of one name.
  for (const key of seen) {
    for (const other of seen) {
      if (other.startsWith(`${key}/`)) return null
    }
  }

  const entry = typeof row.entry === 'string' ? row.entry : 'index.html'

  if (appFileExtension(entry) !== 'html' || !files.some(file => file.path === entry)) return null

  const version = Number(row.version)

  if (!Number.isInteger(version) || version < 1) return null

  const line = (value: unknown, limit: number) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, limit) : '')

  return {
    id: row.id,
    name: line(row.name, 60) || 'App',
    description: line(row.description, 300),
    entry,
    files,
    domains: Array.isArray(row.domains) ? row.domains.filter((domain): domain is string => typeof domain === 'string').slice(0, 50) : [],
    version,
    builtByPrimaryAgent,
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || Number(row.createdAt) || 0
  }
}

/** The app's pages: the only files a navigation inside the app may land on. */
export function appPages(manifest: Pick<AppManifest, 'files'>): string[] {
  return manifest.files.map(file => file.path).filter(path => appFileExtension(path) === 'html')
}
