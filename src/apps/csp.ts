/**
 * The policy an app's pages are loaded under (`docs/artifacts.md` §8.3).
 *
 * An app's files are on the phone's disk and its pages are opened from
 * there, so there is no server to send a `Content-Security-Policy` header.
 * The policy is written into each page instead, ahead of everything the
 * agent wrote, before the page is handed to the web view. It is one wall of
 * several — the web view's own settings and the navigation rules in
 * `navigation.ts` are the others — and the one that governs what a running
 * page may fetch.
 */

import { cleanAppDomain } from './domains'
import { decodeUtf8 } from './utf8'

/** Local files: the page's own folder. See the note on `file:` below. */
const LOCAL = "'self' file:"

/**
 * The policy for an app that has been granted these domains.
 *
 * Nothing is allowed that is not named. What is named:
 *
 * - **Its own files** for scripts, styles, pictures, media and fonts.
 *   Inline script and style are allowed, since a page an agent
 *   writes in one file is mostly that; `eval` is not.
 * - **Granted domains**, over `https` (and `wss` for connections) only, for
 *   connections, pictures, media and fonts — never for script. The code
 *   that runs is the code the agent handed over, whatever is granted.
 *   Plain `http` is never allowed, which is also what keeps a granted name
 *   that resolves to an address on the home network from being of use: the
 *   device there cannot present that name's certificate.
 * - `data:` and `blob:` for pictures and media, which reach nothing.
 *
 * No frames, plugins, form posts or `<base>`, so a page cannot embed, post
 * to, or re-root itself onto anything else.
 *
 * `file:` stands beside `'self'` because browsers do not agree that a page
 * opened from a file has a "self" that other files match. It names every
 * file, not this app's folder — a policy has no way to say a folder — so
 * *which* files can be read at all is the web view's business, not this
 * policy's: on iOS it is told the one folder, and on Android it is not
 * (§8.5 says what that leaves).
 *
 * Domains that are not clean by `cleanAppDomain` are dropped here, however
 * they got this far: a value with a space, a quote or a semicolon in it
 * would otherwise be a second directive of the caller's choosing.
 */
export function buildAppCsp(granted: readonly string[]): string {
  const hosts = granted.filter(domain => cleanAppDomain(domain) === domain)
  const https = hosts.map(domain => `https://${domain}`)
  const connect = [...https, ...hosts.map(domain => `wss://${domain}`)]
  const join = (...parts: string[]) => parts.filter(Boolean).join(' ')

  return [
    "default-src 'none'",
    `script-src ${LOCAL} 'unsafe-inline' 'wasm-unsafe-eval'`,
    `style-src ${LOCAL} 'unsafe-inline'`,
    `img-src ${join(LOCAL, 'data:', 'blob:', ...https)}`,
    `media-src ${join(LOCAL, 'data:', 'blob:', ...https)}`,
    `font-src ${join(LOCAL, 'data:', ...https)}`,
    `connect-src ${connect.length ? connect.join(' ') : "'none'"}`,
    // No workers at all. A worker started from a file answers to the policy
    // that came with *its* file, and a file comes with none; so a worker
    // would be a place in the app where nothing above applies.
    "worker-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "object-src 'none'",
    "manifest-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    // Peer connections are not fetches and no other directive covers them.
    // Engines that do not know this one ignore it; the bridge script also
    // takes the constructors away (`bridge.ts`).
    "webrtc 'block'"
  ].join('; ')
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * A page with the policy in front of it.
 *
 * The policy goes at the very start of the document, before a byte of what
 * the agent wrote, and not "inside the page's `<head>`". Finding the head
 * means reading hostile markup, and a `<head>` inside a comment or a script
 * is all it takes to have the policy land somewhere the browser never reads
 * it as one. At position zero there is nothing ahead of it to be clever
 * with: the parser meets a doctype, then the policy, and only then the
 * page — whose own `<html>` and `<head>` tags fold into the document
 * already begun, and whose own doctype, now late, is ignored.
 *
 * The encoding is declared first for the same reason it is declared at all:
 * a file has no header to say it, and the page's own declaration may now
 * sit too far in to be found.
 */
export function withAppCsp(html: string, csp: string): string {
  const body = html.charCodeAt(0) === 0xfeff ? html.slice(1) : html

  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">\n${body}`
}

/**
 * Whether an SVG is only a picture.
 *
 * An SVG is a document. Shown through `<img>` it is inert, but opened as a
 * page of its own it runs its scripts — and it cannot carry the policy the
 * HTML pages are given. The navigation rules refuse to open one that way;
 * this is the wall behind that one: an SVG with anything in it that could
 * run, or that could smuggle such a thing past this check (an entity
 * declaration, a text encoding other than UTF-8), is not written to the
 * phone at all. Strict to the point of refusing some harmless files, which
 * costs a missing picture.
 */
export function isInertSvg(bytes: Uint8Array): boolean {
  const text = decodeUtf8(bytes)

  if (text === null || text.includes('\u0000')) return false

  return !/<!doctype|<!entity|<\?xml-stylesheet|<[\w:.-]*script|<[\w:.-]*foreignobject|<[\w:.-]*(?:iframe|embed|object|handler|listener)\b|\bon[a-z]+\s*=|javascript:|data:\s*text\/html|data:\s*image\/svg/i.test(
    text
  )
}
