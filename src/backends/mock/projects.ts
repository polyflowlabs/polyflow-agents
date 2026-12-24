/**
 * The demo agent's projects, kept in memory.
 *
 * Separate from the backend so the rules can be tested without the rest of it
 * (which reaches `expo-file-system`), and written to behave as the plugin's
 * store does: one default project that keeps its name and cannot be removed,
 * names cleaned the same way, the same ceiling.
 */

import { cleanProjectName, isHandoffPolicy, orderProjects, type Project, type ProjectPatch } from '@/domain'

export const MOCK_DEFAULT_PROJECT_ID = 'general'
export const MOCK_MAX_PROJECTS = 50

export interface MockProjects {
  list(): Project[]
  create(name: string): Project
  update(id: string, patch: ProjectPatch): Project
  remove(id: string): void
}

/**
 * `exampleSessionId` is a seeded session the example project is already
 * talking in, so the demo shows both states: General with nothing said yet,
 * and a project that opens onto a conversation.
 */
export function createMockProjects(options: { seed?: boolean; exampleSessionId?: string | null; now?: () => number } = {}): MockProjects {
  const now = options.now ?? Date.now
  const started = now()
  let counter = 0

  let projects: Project[] = [
    { id: MOCK_DEFAULT_PROJECT_ID, name: 'General', sessionId: null, sessionIds: [], updatedAt: started, isDefault: true, handoff: 'ask' }
  ]

  if (options.seed !== false) {
    projects.push({
      id: 'p-homelab0',
      name: 'Homelab',
      sessionId: options.exampleSessionId ?? null,
      sessionIds: options.exampleSessionId ? [options.exampleSessionId] : [],
      updatedAt: started - 60 * 60_000,
      isDefault: false,
      handoff: 'ask'
    })
  }

  const find = (id: string): Project => {
    const project = projects.find(candidate => candidate.id === id)

    if (!project) throw new Error('No such project.')

    return project
  }

  const named = (input: string): string => {
    const name = cleanProjectName(input)

    if (!name) throw new Error('A project name is 1 to 60 characters.')

    return name
  }

  return {
    list: () => orderProjects(projects),

    create(input) {
      const name = named(input)

      if (projects.length >= MOCK_MAX_PROJECTS) throw new Error(`This agent already has ${MOCK_MAX_PROJECTS} projects; delete one first.`)

      counter += 1

      const project: Project = {
        id: `p-${counter.toString(16).padStart(8, '0')}`,
        name,
        sessionId: null,
        sessionIds: [],
        updatedAt: now(),
        isDefault: false,
        handoff: 'ask'
      }

      projects = [...projects, project]

      return project
    },

    update(id, patch) {
      const current = find(id)

      if (patch.name !== undefined && current.isDefault) throw new Error('The General project cannot be renamed.')

      if (patch.handoff !== undefined && !isHandoffPolicy(patch.handoff)) throw new Error('A hand-off setting is ask, allow or never.')
      // The private agent writes what is sent, and in General that may hold
      // something private, so General always asks (§7.22).
      if (patch.handoff === 'allow' && current.isDefault) throw new Error('The General project always asks before a hand-off.')

      const name = patch.name === undefined ? current.name : named(patch.name)
      const sessionId = patch.sessionId === undefined ? current.sessionId : patch.sessionId || null
      const changed = name !== current.name || sessionId !== current.sessionId
      // Not a change to the conversation, so the project keeps its place in the list.
      const handoff = patch.handoff ?? current.handoff
      // Current first, then the ones it started fresh from, as the host keeps them.
      const sessionIds = [...(sessionId ? [sessionId] : []), ...(current.sessionIds ?? []).filter(value => value !== sessionId)]
      const moved: Project = changed ? { ...current, name, sessionId, sessionIds, updatedAt: now() } : current
      const next: Project = handoff !== moved.handoff && handoff !== undefined ? { ...moved, handoff } : moved

      projects = projects.map(project => (project.id === id ? next : project))

      return next
    },

    remove(id) {
      if (find(id).isDefault) throw new Error('The General project cannot be deleted.')

      projects = projects.filter(project => project.id !== id)
    }
  }
}
