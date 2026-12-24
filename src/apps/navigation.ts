/**
 * Where an app's web view may go (`docs/artifacts.md` §8.3).
 *
 * The policy written into each page (`csp.ts`) governs what a page fetches.
 * It says nothing about the page *leaving* — a link, a `location =`, a
 * `window.open` — and a page that has left for somewhere the policy was
 * never written is a page with no policy. So every navigation the web view
 * reports is judged here, and the answer for almost all of them is no.
 */

import { parseOutsideUrl, urlIsGranted } from './domains'

export interface AppNavigation {
  url: string
  /** The native event's word. Only an explicit `false` marks a frame inside the page. */
  isTopFrame?: boolean
}

export interface AppNavigationRules {
  /**
   * The tail every one of this app's page URLs has before the page's own
   * path: `/…/<agent>/<id>-v<n>/run/`. Matched as a tail rather than as the
   * whole address because the platforms report one folder under more than
   * one name (`/var/…` and `/private/var/…` on iOS), and a rule that
   * tripped over that would block the app's own first page.
   */
  rootMarker: string
  /** The app's `.html` files, by their paths in the manifest. */
  pages: readonly string[]
  /** The domains the person has allowed this app. */
  granted: readonly string[]
}

export type AppNavigationVerdict =
  /** One of the app's own pages: let the web view load it. */
  | { action: 'allow' }
  /** Not somewhere an app may go, and not something to offer the person either. */
  | { action: 'block' }
  /**
   * A web address. Never loaded in the app's web view; the screen may offer
   * to open it in the system browser, after asking. `granted` says whether
   * it is on a domain the person already allowed the app, which the
   * question can mention.
   */
  | { action: 'external'; url: string; host: string; granted: boolean }

/** The app page a `file:` URL names, or null when it names none of them. */
function pageOf(url: string, rules: AppNavigationRules): string | null {
  if (!/^file:\/\//i.test(url)) return null

  const address = url.replace(/[?#].*$/, '')

  if (address.includes('\\') || address.includes('/../') || address.includes('/./')) return null

  const at = address.indexOf(rules.rootMarker)

  if (at === -1 || !rules.rootMarker.startsWith('/') || !rules.rootMarker.endsWith('/')) return null

  // From the marker on, the path is this app's own: plain ASCII with
  // nothing to escape, so an escape there is not one of its pages. Ahead of
  // the marker is the phone's business — a simulator's cache folder can sit
  // under a home directory with a space in its name.
  const path = address.slice(at + rules.rootMarker.length)

  return !path.includes('%') && rules.pages.includes(path) ? path : null
}

/**
 * What to do with a load the web view is about to start.
 *
 * - **A frame inside the page** is refused. The policy already forbids
 *   frames; this is the same answer from the other side.
 * - **One of the app's own `.html` pages** is allowed, with whatever query
 *   or `#anchor` it carries. Only pages: an SVG or a text file opened as a
 *   document would be a document without the policy.
 * - **A web address** is never loaded here. It is handed back as
 *   `external` for the screen to ask about.
 * - **Everything else** is refused: `javascript:`, `data:`, `blob:`,
 *   `about:`, another app's files, a `tel:` or an app link. Some of those
 *   are harmless; none is something an app needs badly enough to be worth
 *   telling apart from the ones that are not.
 */
export function judgeAppNavigation(navigation: AppNavigation, rules: AppNavigationRules): AppNavigationVerdict {
  if (navigation.isTopFrame === false) return { action: 'block' }
  if (pageOf(navigation.url, rules) !== null) return { action: 'allow' }

  const outside = parseOutsideUrl(navigation.url)

  if (outside && (outside.scheme === 'http' || outside.scheme === 'https')) {
    return { action: 'external', url: navigation.url, host: outside.host, granted: urlIsGranted(navigation.url, rules.granted) }
  }

  return { action: 'block' }
}

/**
 * Whether a URL the web view says it is showing is one of the app's pages.
 *
 * The check after the fact. The web view is asked before most loads, not
 * all of them, and not identically on both platforms; so the screen also
 * looks at where the web view says it *is*, and closes the app if that is
 * ever somewhere else. The same test is put to the address a bridge
 * message says it came from.
 */
export function isAppPageUrl(url: unknown, rules: Pick<AppNavigationRules, 'rootMarker' | 'pages'>): boolean {
  return typeof url === 'string' && pageOf(url, { ...rules, granted: [] }) !== null
}
