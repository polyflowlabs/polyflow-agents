/**
 * The decisions about projects that are worth testing without a screen (§7.21).
 *
 * Pure, and apart from `projects.ts`, for the reason `query-cache-policy` is
 * apart from its persistence: that file reaches AsyncStorage and React Query,
 * and none of what is decided here needs either.
 */

import { orderProjects, type Project } from '@/domain'

/**
 * Whether the app has projects to show for this agent.
 *
 * - `available`: draw them.
 * - `loading`: not known yet. Drawn as `unavailable`, never as a spinner or
 *   an error: the answer usually arrives from the cache before the first frame.
 * - `unavailable`: the app as it was before projects, with nothing said.
 */
export type ProjectsAvailability = 'available' | 'loading' | 'unavailable'

/** An HTTP status carried on a thrown error, read structurally (see `artifacts.ts`). */
function statusOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null

  const status = (error as { status?: unknown }).status

  return typeof status === 'number' ? status : null
}

/**
 * The host answered, and the answer is that it has no projects for us.
 *
 * A 404 is a host without the plugin, or with one from before projects. Any
 * other refusal of the request itself — a profile name the plugin will not
 * take, a method it does not know — is the same kind of fact: asking again
 * gets the same answer. Not the statuses that are about *this moment*: a
 * session that expired, a timeout, a rate limit.
 */
export function projectsRefused(error: unknown): boolean {
  const status = statusOf(error)

  if (status === null || status < 400 || status >= 500) return false

  return status !== 401 && status !== 403 && status !== 408 && status !== 429
}

/** One more try for trouble that might pass; none for a host that said no. */
export function shouldRetryProjects(failureCount: number, error: unknown): boolean {
  return !projectsRefused(error) && failureCount < 1
}

/**
 * The rule: the backend kind has projects *and* the list has been read.
 *
 * A list read earlier still counts while the host cannot be reached — the app
 * opens onto the project it showed last time rather than forgetting it has
 * any. It stops counting the moment the host says it has none: a plugin that
 * was removed must not leave its projects on screen out of the cache.
 */
export function projectsAvailability(input: { capable: boolean; hasData: boolean; error: unknown }): ProjectsAvailability {
  if (!input.capable) return 'unavailable'
  if (input.error && projectsRefused(input.error)) return 'unavailable'
  if (input.hasData) return 'available'

  return input.error ? 'unavailable' : 'loading'
}

/**
 * The project the app is on.
 *
 * The stored pick when it still exists; otherwise the default project, which
 * always does. The pick is per device and the list is per host, so a project
 * deleted from another phone is an ordinary way to arrive here. Null only for
 * an empty list, which no host sends.
 */
export function pickCurrentProject(projects: readonly Project[], storedId: string | null | undefined): Project | null {
  return (
    (storedId ? projects.find(project => project.id === storedId) : undefined) ??
    projects.find(project => project.isDefault) ??
    projects[0] ??
    null
  )
}

/** The list with one project added or replaced, back in drawing order. */
export function withProject(projects: readonly Project[], project: Project): Project[] {
  return orderProjects([...projects.filter(candidate => candidate.id !== project.id), project])
}

/** The list without one project. */
export function withoutProject(projects: readonly Project[], id: string): Project[] {
  return projects.filter(project => project.id !== id)
}
