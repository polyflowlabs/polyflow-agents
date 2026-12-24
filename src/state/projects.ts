/**
 * Projects, as server state, and which one this phone is on (§7.21).
 *
 * Two different kinds of state, deliberately in two places. The *list* is the
 * host's and is a query like any other, keyed by agent scope. Which project is
 * *selected* is this device's: two phones on one host can be looking at
 * different projects, so it is kept here and never written to the host.
 */

import AsyncStorage from '@react-native-async-storage/async-storage'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef } from 'react'
import { create } from 'zustand'

import type { AgentBackend, AgentId, Project, SessionId } from '@/domain'

import {
  pickCurrentProject,
  projectsAvailability,
  type ProjectsAvailability,
  shouldRetryProjects,
  withoutProject,
  withProject
} from './project-rules'

export const projectsKey = (scope: string) => ['agent', scope, 'projects'] as const

/** Whether this backend kind keeps projects at all. */
export function supportsProjects(backend: AgentBackend | null): boolean {
  return backend?.capabilities.projects === true
}

export function useProjects(scope: string, backend: AgentBackend | null) {
  const queryKey = useMemo(() => projectsKey(scope), [scope])

  const query = useQuery<Project[]>({
    queryKey,
    enabled: supportsProjects(backend),
    queryFn: () => backend!.listProjects(),
    // A host that has no projects will not grow them between two requests.
    retry: shouldRetryProjects
  })

  /**
   * A new socket is a reason to ask again, and the only automatic one.
   *
   * The list is read by the sidebar, which never remounts, so nothing else
   * would. This is what picks up a project made on another device while the
   * app was away, and what gives a list that failed for want of a network its
   * next chance — once per dial, which is the connection's own backoff rather
   * than a loop of this hook's.
   */
  const refetch = query.refetch
  const dialledWith = useRef<AgentBackend | null>(null)

  useEffect(() => {
    if (!backend || !supportsProjects(backend)) return

    const redialled = dialledWith.current !== null && dialledWith.current !== backend

    dialledWith.current = backend

    // Every reader of the list runs this; they share one request rather than
    // each cancelling the last.
    if (redialled) void refetch({ cancelRefetch: false })
  }, [backend, refetch])

  return query
}

export interface ProjectsState {
  availability: ProjectsAvailability
  /** Empty unless `availability` is `available`. */
  projects: Project[]
}

const NO_PROJECTS: Project[] = []

/**
 * The list and whether to draw it, as every caller wants them: together.
 *
 * `capable` is read off the *kind* when there is no backend to ask — the gap
 * during a dial — by way of whether a list is already cached: a cache can
 * only have been filled by a backend that had the capability.
 */
export function useProjectsState(scope: string, backend: AgentBackend | null): ProjectsState {
  const query = useProjects(scope, backend)
  const hasData = query.data !== undefined

  const availability = projectsAvailability({
    capable: backend ? supportsProjects(backend) : hasData,
    hasData,
    error: query.error
  })

  return { availability, projects: availability === 'available' ? (query.data ?? NO_PROJECTS) : NO_PROJECTS }
}

/**
 * Create, change, delete — each writing the host's answer into the list.
 *
 * Not optimistic. The one change that would feel faster for it is the first
 * message pointing a project at its new session, and that is the one where a
 * guess that turned out wrong would take a conversation off the screen
 * mid-turn.
 */
export function useProjectActions(scope: string, backend: AgentBackend | null) {
  const queryClient = useQueryClient()
  const edit = (change: (projects: Project[]) => Project[]) =>
    queryClient.setQueryData<Project[]>(projectsKey(scope), current => (current ? change(current) : current))

  const create = useMutation({
    mutationFn: async (name: string): Promise<Project> => {
      if (!backend) throw new Error('Not connected')

      return backend.createProject(name)
    },
    onSuccess: project => edit(projects => withProject(projects, project))
  })

  const update = useMutation({
    mutationFn: async ({ id, patch }: { id: string; patch: { name?: string; sessionId?: SessionId | null } }): Promise<Project> => {
      if (!backend) throw new Error('Not connected')

      return backend.updateProject(id, patch)
    },
    onSuccess: project => edit(projects => withProject(projects, project))
  })

  const remove = useMutation({
    mutationFn: async (id: string): Promise<void> => {
      if (!backend) throw new Error('Not connected')

      await backend.deleteProject(id)
    },
    onSuccess: (_result, id) => edit(projects => withoutProject(projects, id))
  })

  return { create, update, remove }
}

// --- Which project this phone is on ----------------------------------------

const STORAGE_KEY = 'project-selection/v1'

interface SelectionState {
  /** Agent id → project id. An agent with no entry is on its default project. */
  selected: Record<AgentId, string>
  hydrated: boolean
  hydrate: () => Promise<void>
  select: (agentId: AgentId, projectId: string) => void
}

export const useProjectSelection = create<SelectionState>((set, get) => ({
  selected: {},
  hydrated: false,

  async hydrate() {
    if (get().hydrated) return

    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY)
      const stored: unknown = raw ? JSON.parse(raw) : null

      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        const selected: Record<AgentId, string> = {}

        for (const [agentId, projectId] of Object.entries(stored)) {
          if (typeof projectId === 'string' && projectId) selected[agentId] = projectId
        }

        // Anything picked before the read came back wins over what was stored.
        set({ selected: { ...selected, ...get().selected } })
      }
    } catch {
      // An unreadable pick is no pick: every agent opens on its default project.
    }

    set({ hydrated: true })
  },

  select(agentId, projectId) {
    if (!agentId || get().selected[agentId] === projectId) return

    set(state => ({ selected: { ...state.selected, [agentId]: projectId } }))

    void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(get().selected)).catch(() => undefined)
  }
}))

/**
 * The project this agent is on, or null while that is not known.
 *
 * Null until the stored pick has been read, so the app does not open on the
 * default project and then jump to the one you were actually in.
 */
export function useCurrentProject(agentId: AgentId, projects: readonly Project[]): Project | null {
  const hydrated = useProjectSelection(state => state.hydrated)
  const storedId = useProjectSelection(state => state.selected[agentId])

  return useMemo(() => (hydrated ? pickCurrentProject(projects, storedId) : null), [hydrated, projects, storedId])
}
