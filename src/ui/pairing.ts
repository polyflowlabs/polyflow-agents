/**
 * Pairing by QR code: the pure half.
 *
 * `polyflow-host pair-phone` shows a QR code holding a link like
 *
 *     polyflowagents://pair?h=192.168.1.20:9119&p=9121&c=<code>
 *
 * `h` is the host the app will talk to, `p` the port of the host's side door,
 * and `c` a code that works once, for ten minutes. The phone trades the code
 * at the side door for a token of its own and signs in with that from then
 * on, so the link carries no password and is worthless once used.
 *
 * A link can come from anywhere: a camera, a web page, a message. Nothing
 * here connects by itself; the screen shows the address and asks first.
 */

export interface PairingLink {
  /** `host:port` of the agent, as the app dials it. */
  host: string
  /** `host:port` of the side door the code is traded at. */
  door: string
  code: string
}

const SCHEME = /^polyflowagents:\/\/\/?pair\/?\?/i
const HOST = /^(\[[0-9a-f:]+\]|[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?)(:\d{1,5})?$/i
const CODE = /^[A-Za-z0-9_-]{16,128}$/

const first = (value: unknown): string => (Array.isArray(value) ? String(value[0] ?? '') : typeof value === 'string' ? value : '')

const validPort = (text: string): boolean => /^\d{1,5}$/.test(text) && Number(text) >= 1 && Number(text) <= 65535

/** The pairing a link's three parameters describe, or null when any is not what it should be. */
export function pairingFromParams(params: { h?: unknown; p?: unknown; c?: unknown }): PairingLink | null {
  const host = first(params.h).trim()
  const port = first(params.p).trim()
  const code = first(params.c).trim()

  if (!HOST.test(host) || !validPort(port) || !CODE.test(code)) return null

  const hostPort = /:(\d{1,5})$/.exec(host.replace(/^\[[^\]]*\]/, ''))

  if (hostPort && !validPort(hostPort[1])) return null

  // The side door is on the same machine: the host's name, the door's port.
  const name = hostPort ? host.slice(0, host.length - hostPort[0].length) : host

  return { host, door: `${name}:${port}`, code }
}

/** A pairing link as scanned or pasted, or null for any other text. */
export function parsePairingLink(text: string): PairingLink | null {
  const trimmed = text.trim()

  if (!SCHEME.test(trimmed)) return null

  const params: Record<string, string> = {}

  for (const pair of trimmed.slice(trimmed.indexOf('?') + 1).split('&')) {
    const [key, value = ''] = pair.split('=', 2)

    try {
      params[decodeURIComponent(key)] = decodeURIComponent(value)
    } catch {
      return null
    }
  }

  return pairingFromParams(params)
}

/** Why a code could not be traded, in words for the person holding the phone. */
export class PairingError extends Error {}

/**
 * Trade the code for this phone's token.
 *
 * Over plain HTTP, like the rest of a host on a home network: the door is
 * reached by address, and nothing terminates TLS in front of it.
 */
export async function redeemPairingCode(link: PairingLink, name: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  let response: Response

  try {
    response = await fetchImpl(`http://${link.door}/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: link.code, name }),
      signal: controller.signal
    })
  } catch {
    throw new PairingError(`Could not reach ${link.door}. The phone has to be on the same network as the host.`)
  } finally {
    clearTimeout(timer)
  }

  if (response.status === 403) {
    throw new PairingError('That code has been used or has run out. Show a new one with `polyflow-host pair-phone`.')
  }

  const body: unknown = response.ok ? await response.json().catch(() => null) : null
  const token = body && typeof body === 'object' ? (body as { token?: unknown }).token : null

  if (typeof token !== 'string' || !token) throw new PairingError(`${link.door} did not answer as a Polyflow host does.`)

  return token
}
