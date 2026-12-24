/**
 * The rules about projects that hold whichever backend keeps them (§7.21).
 *
 * Pure, and in the domain rather than in a backend, because three places need
 * to agree on them: the Hermes mapping, the demo agent, and the cache the app
 * edits while a change is on its way to the host.
 */

import type { Project } from './models'

/** The longest name a project may have. The host enforces the same number. */
export const MAX_PROJECT_NAME_LENGTH = 60

// C0 and C1 controls. A name is one line of text; a pasted newline or tab is
// noise in a row label, not part of it.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g

/**
 * A name as it will be stored, or null when nothing usable is left.
 *
 * The host cleans a name the same way. Doing it here first means the field
 * can refuse an empty name without a round trip, and what the host answers
 * with is what was already on screen.
 */
export function cleanProjectName(input: string): string | null {
  const name = input.replace(CONTROL_CHARACTERS, '').trim()

  if (!name || name.length > MAX_PROJECT_NAME_LENGTH) return null

  return name
}

/**
 * The order projects are drawn in: the default one first, then most recently
 * changed. Ties fall back to the id so the list never reshuffles on its own.
 */
export function orderProjects(projects: readonly Project[]): Project[] {
  return [...projects].sort(
    (a, b) =>
      Number(b.isDefault) - Number(a.isDefault) ||
      b.updatedAt - a.updatedAt ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
}
