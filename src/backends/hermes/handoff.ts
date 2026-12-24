/**
 * Waiting hand-offs as the `polyflow_agents_push` plugin's route describes
 * them (`host/polyflow_agents_push/handoff.py`), mapped into the domain.
 *
 * Its own module, like `projects.ts`, so the mapping is tested without a
 * socket. Stricter than that one: a row missing its text or its hash is not
 * shown at all, because a card whose text might not be what is sent is worse
 * than no card.
 */

import type { HandoffRequest } from '@/domain'

/** One waiting hand-off on the wire. Times are unix seconds, on the host's clock. */
export interface HandoffRow {
  id: string
  sessionId: string
  text: string
  sha256: string
  createdAt?: number
  expiresAt?: number
  /** How long is left, as a length: the phone's clock is not the host's. */
  remainingSeconds?: number
}

const SHA256 = /^[0-9a-f]{64}$/

/** One row, or null for something that cannot be shown as a hand-off. */
export function toHandoffRequest(row: unknown, now: number): HandoffRequest | null {
  if (typeof row !== 'object' || row === null) return null

  const { id, sessionId, text, sha256, remainingSeconds } = row as Partial<Record<keyof HandoffRow, unknown>>

  if (typeof id !== 'string' || !id) return null
  if (typeof text !== 'string' || !text) return null
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return null

  const left = Number(remainingSeconds)

  return {
    id,
    sessionId: typeof sessionId === 'string' ? sessionId : '',
    text,
    digest: sha256,
    // Anchored where it arrives. No length reported means no countdown,
    // never an assumed one (§7.6 says the same of approvals).
    expiresAt: typeof remainingSeconds === 'number' && Number.isFinite(left) && left >= 0 ? now + left * 1000 : null
  }
}

/**
 * The waiting hand-offs in an answer, oldest first as the host sends them.
 *
 * Throws when the answer is not that list at all, so the caller can tell a
 * host with nothing waiting from something else mounted on the path.
 */
export function toHandoffRequests(response: unknown, now: number): HandoffRequest[] {
  const rows = (response as { pending?: unknown } | null | undefined)?.pending

  if (!Array.isArray(rows)) throw new Error('The host did not answer with a list of hand-offs.')

  const seen = new Set<string>()
  const requests: HandoffRequest[] = []

  for (const row of rows) {
    const request = toHandoffRequest(row, now)

    if (!request || seen.has(request.id)) continue

    seen.add(request.id)
    requests.push(request)
  }

  return requests
}
