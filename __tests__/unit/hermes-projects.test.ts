/**
 * Projects off the wire (`host/polyflow_agents_push/projects.py`), and the
 * requests that fetch and change them.
 */

import { describe, expect, it } from '@jest/globals'

import { toProject, toProjectResult, toProjects } from '@/backends/hermes/projects'
import { HermesRest } from '@/backends/hermes/rest'
import { projectArtifactsQuery, projectArtifactsRoute } from '@/state/artifacts'

describe('toProject', () => {
  it('maps a row, with its time in milliseconds', () => {
    expect(toProject({ id: 'p-0a1b2c3d', name: 'Kitchen', profile: '', sessionId: '20260818_195944_3b37eb', createdAt: 1_700_000_000, updatedAt: 1_700_000_100 })).toEqual({
      id: 'p-0a1b2c3d',
      name: 'Kitchen',
      sessionId: '20260818_195944_3b37eb',
      updatedAt: 1_700_000_100_000,
      isDefault: false
    })
  })

  it('keeps the conversations a project has had, where the host lists them', () => {
    expect(toProject({ id: 'p-1', name: 'A', sessionId: 's2', sessionIds: ['s2', 's1', '', 7] })?.sessionIds).toEqual(['s2', 's1'])
    expect(toProject({ id: 'p-1', name: 'A', sessionId: null, sessionIds: [] })?.sessionIds).toEqual([])
    // An older host says nothing, and that is not the same as "none".
    expect(toProject({ id: 'p-1', name: 'A', sessionId: 's2' })).not.toHaveProperty('sessionIds')
  })

  it('knows the default project by its id', () => {
    expect(toProject({ id: 'general', name: 'General', sessionId: null, updatedAt: 1 })).toMatchObject({ isDefault: true, sessionId: null })
  })

  it('reads a missing or empty session as none yet', () => {
    expect(toProject({ id: 'p-1', name: 'A' })?.sessionId).toBeNull()
    expect(toProject({ id: 'p-1', name: 'A', sessionId: '' })?.sessionId).toBeNull()
    expect(toProject({ id: 'p-1', name: 'A', sessionId: 7 })?.sessionId).toBeNull()
  })

  it('gives a nameless row a name rather than dropping the project', () => {
    expect(toProject({ id: 'p-1', name: '  ' })?.name).toBe('Untitled')
    expect(toProject({ id: 'general' })?.name).toBe('General')
  })

  it('reads an absent or nonsense time as zero', () => {
    expect(toProject({ id: 'p-1', name: 'A' })?.updatedAt).toBe(0)
    expect(toProject({ id: 'p-1', name: 'A', updatedAt: 'soon' })?.updatedAt).toBe(0)
  })

  it('refuses what is not a project', () => {
    expect(toProject(null)).toBeNull()
    expect(toProject('general')).toBeNull()
    expect(toProject({ name: 'No id' })).toBeNull()
    expect(toProject({ id: '' })).toBeNull()
    expect(toProject({ id: 4 })).toBeNull()
  })
})

describe('toProjects', () => {
  it('orders the list the way the app draws it, whatever order it arrived in', () => {
    const projects = toProjects({
      projects: [
        { id: 'p-old', name: 'Old', updatedAt: 10 },
        { id: 'general', name: 'General', updatedAt: 1 },
        { id: 'p-new', name: 'New', updatedAt: 30 }
      ]
    })

    expect(projects.map(project => project.id)).toEqual(['general', 'p-new', 'p-old'])
  })

  it('drops rows that are not projects, and a second row with an id already seen', () => {
    const projects = toProjects({ projects: [{ id: 'general', name: 'General' }, null, { name: 'x' }, { id: 'general', name: 'Twin' }] })

    expect(projects).toHaveLength(1)
    expect(projects[0].name).toBe('General')
  })

  it('throws on an answer that is not a project list, so the app falls back', () => {
    expect(() => toProjects(undefined)).toThrow()
    expect(() => toProjects({})).toThrow()
    expect(() => toProjects({ projects: 'none' })).toThrow()
    expect(() => toProjects({ devices: [] })).toThrow()
  })
})

describe('toProjectResult', () => {
  it('reads the project out of a create or update answer', () => {
    expect(toProjectResult({ ok: true, project: { id: 'p-1', name: 'A', updatedAt: 2 } })).toMatchObject({ id: 'p-1', name: 'A', updatedAt: 2000 })
  })

  it('throws when the answer carries no project', () => {
    expect(() => toProjectResult({ ok: true })).toThrow()
    expect(() => toProjectResult(undefined)).toThrow()
  })
})

interface Call {
  url: string
  method: string
  body: unknown
}

function recordingFetch(answer: unknown = { ok: true }): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })

    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  return { fetchImpl, calls }
}

describe('HermesRest projects', () => {
  const base = 'http://hermes.test:9119/api/plugins/polyflow_agents_push/projects'

  it('lists the default profile by naming none', async () => {
    const { fetchImpl, calls } = recordingFetch({ projects: [] })

    await new HermesRest({ host: 'hermes.test:9119', fetchImpl }).listProjects()

    expect(calls).toEqual([{ url: base, method: 'GET', body: undefined }])
  })

  it('names the agent\'s profile on every request', async () => {
    const { fetchImpl, calls } = recordingFetch()
    const rest = new HermesRest({ host: 'hermes.test:9119', profile: 'greg', fetchImpl })

    await rest.listProjects()
    await rest.createProject('Kitchen')
    await rest.updateProject('p-1', { sessionId: null })
    await rest.deleteProject('p-1')

    expect(calls).toEqual([
      { url: `${base}?profile=greg`, method: 'GET', body: undefined },
      { url: `${base}?profile=greg`, method: 'POST', body: { name: 'Kitchen' } },
      // Null is sent, not left out: it is what starts a project's conversation over.
      { url: `${base}/p-1?profile=greg`, method: 'PATCH', body: { sessionId: null } },
      { url: `${base}/p-1?profile=greg`, method: 'DELETE', body: undefined }
    ])
  })

  it('carries a 404 from a host without the routes as a status the app can read', async () => {
    const fetchImpl = (async () => new Response('{"detail":"Not Found"}', { status: 404 })) as typeof fetch

    await expect(new HermesRest({ host: 'hermes.test:9119', fetchImpl }).listProjects()).rejects.toMatchObject({ status: 404 })
  })
})

describe('what to ask for to see a project\'s artifacts', () => {
  it('asks for the whole project where the host keeps its conversations', () => {
    expect(projectArtifactsQuery({ id: 'p-1', sessionId: null, sessionIds: [] })).toEqual({ projectId: 'p-1' })
    expect(projectArtifactsRoute({ id: 'p-1', sessionId: 's2', sessionIds: ['s2', 's1'] })).toEqual({ pathname: '/artifacts', params: { project: 'p-1' } })
  })

  it('asks an older host for the current conversation, and for nothing without one', () => {
    expect(projectArtifactsQuery({ id: 'p-1', sessionId: 's2' })).toEqual({ sessionId: 's2' })
    expect(projectArtifactsRoute({ id: 'p-1', sessionId: 's2' })).toEqual({ pathname: '/artifacts', params: { session: 's2' } })
    expect(projectArtifactsQuery({ id: 'p-1', sessionId: null })).toBeNull()
    expect(projectArtifactsRoute({ id: 'p-1', sessionId: null })).toBeNull()
  })

  it('names the project in the request', async () => {
    const { fetchImpl, calls } = recordingFetch({ artifacts: [], total: 0 })

    await new HermesRest({ host: 'hermes.test:9119', fetchImpl }).listArtifacts({ project: 'p-1', limit: 5 })

    expect(calls[0].url).toContain('project=p-1')
  })
})
