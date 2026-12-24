/**
 * Projects as the `polyflow_agents_push` plugin's routes describe them, and
 * the mapping into the domain's `Project` (`host/polyflow_agents_push/projects.py`).
 *
 * Its own module, like `scheduled.ts`, so the mapping can be tested without a
 * socket: the route is this repo's own, but a host is not always running this
 * repo's current plugin, so nothing about a row is taken on trust.
 */

import { isHandoffPolicy, orderProjects, type Project } from '@/domain'

/** The id the plugin gives the project every profile has. */
export const GENERAL_PROJECT_ID = 'general'

/** One project on the wire. Times are unix seconds. */
export interface ProjectRow {
  id: string
  name: string
  /** `""` for the default profile. */
  profile?: string
  sessionId?: string | null
  /** Every session the project has had, current first. Absent on an older host. */
  sessionIds?: string[]
  /** `ask`, `allow` or `never`; absent where this agent has nothing to hand off to. */
  handoff?: string
  createdAt?: number
  updatedAt?: number
}

/** One row, or null for something that is not a project. */
export function toProject(row: unknown): Project | null {
  if (typeof row !== 'object' || row === null) return null

  const { id, name, sessionId, sessionIds, updatedAt, handoff } = row as Partial<Record<keyof ProjectRow, unknown>>

  if (typeof id !== 'string' || !id) return null

  const isDefault = id === GENERAL_PROJECT_ID
  const label = typeof name === 'string' ? name.trim() : ''
  const seconds = Number(updatedAt)

  return {
    id,
    // A row with no name is still a project someone can open and rename.
    name: label || (isDefault ? 'General' : 'Untitled'),
    sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null,
    updatedAt: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0,
    isDefault,
    ...(Array.isArray(sessionIds) ? { sessionIds: sessionIds.filter((value): value is string => typeof value === 'string' && value.length > 0) } : {}),
    // Only when the host said so, and never "allow" for the default project,
    // whatever the host said: that one always asks (§7.22).
    ...(isHandoffPolicy(handoff) ? { handoff: isDefault && handoff === 'allow' ? ('ask' as const) : handoff } : {})
  }
}

/**
 * The list, in the app's order.
 *
 * Sorted again here even though the host sorts: the order is the app's rule,
 * and the cache is re-sorted with the same function after every local edit.
 * Throws when the answer is not a project list at all — an old plugin, or
 * something else mounted on the path — so the caller can tell "no projects on
 * this host" from "a host with projects".
 */
export function toProjects(response: unknown): Project[] {
  const rows = (response as { projects?: unknown } | null | undefined)?.projects

  if (!Array.isArray(rows)) throw new Error('The host did not answer with a project list.')

  const seen = new Set<string>()
  const projects: Project[] = []

  for (const row of rows) {
    const project = toProject(row)

    if (!project || seen.has(project.id)) continue

    seen.add(project.id)
    projects.push(project)
  }

  return orderProjects(projects)
}

/** The project inside a create or update answer. */
export function toProjectResult(response: unknown): Project {
  const project = toProject((response as { project?: unknown } | null | undefined)?.project)

  if (!project) throw new Error('The host did not answer with the project.')

  return project
}
