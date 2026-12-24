/**
 * The decisions about projects (§7.21) that hold without a screen: whether
 * there are any to draw, and which one the app is on.
 */

import { describe, expect, it } from '@jest/globals'

import { cleanProjectName, orderProjects, type Project } from '@/domain'
import {
  pickCurrentProject,
  projectsAvailability,
  projectsRefused,
  shouldRetryProjects,
  withoutProject,
  withProject
} from '@/state/project-rules'

const project = (id: string, over: Partial<Project> = {}): Project => ({
  id,
  name: id,
  sessionId: null,
  updatedAt: 0,
  isDefault: id === 'general',
  ...over
})

/** What a REST failure looks like from above the backend seam: an error with a status. */
const http = (status: number) => Object.assign(new Error(`Hermes API ${status}`), { status })

describe('projectsAvailability', () => {
  it('is available once a capable backend has listed them', () => {
    expect(projectsAvailability({ capable: true, hasData: true, error: null })).toBe('available')
  })

  it('is unavailable on a backend without the capability, whatever is cached', () => {
    expect(projectsAvailability({ capable: false, hasData: false, error: null })).toBe('unavailable')
    expect(projectsAvailability({ capable: false, hasData: true, error: null })).toBe('unavailable')
  })

  it('is loading, not an error, until the list has answered', () => {
    expect(projectsAvailability({ capable: true, hasData: false, error: null })).toBe('loading')
  })

  it('is unavailable on a host without the plugin', () => {
    expect(projectsAvailability({ capable: true, hasData: false, error: http(404) })).toBe('unavailable')
  })

  it('is unavailable when the list fails for any other reason and nothing was read before', () => {
    expect(projectsAvailability({ capable: true, hasData: false, error: http(500) })).toBe('unavailable')
    expect(projectsAvailability({ capable: true, hasData: false, error: new Error('Network request failed') })).toBe('unavailable')
  })

  it('keeps showing a list read earlier while the host cannot be reached', () => {
    expect(projectsAvailability({ capable: true, hasData: true, error: new Error('Network request failed') })).toBe('available')
    expect(projectsAvailability({ capable: true, hasData: true, error: http(503) })).toBe('available')
  })

  it('drops a cached list the moment the host says it has no projects', () => {
    // The plugin was removed, or rolled back to one from before projects.
    expect(projectsAvailability({ capable: true, hasData: true, error: http(404) })).toBe('unavailable')
  })
})

describe('projectsRefused', () => {
  it('reads a missing route and a rejected request as the host saying no', () => {
    expect(projectsRefused(http(404))).toBe(true)
    expect(projectsRefused(http(400))).toBe(true)
    expect(projectsRefused(http(405))).toBe(true)
  })

  it('does not read trouble that may pass as a refusal', () => {
    for (const status of [401, 403, 408, 429, 500, 502, 503]) expect(projectsRefused(http(status))).toBe(false)

    expect(projectsRefused(new Error('Network request failed'))).toBe(false)
    expect(projectsRefused(null)).toBe(false)
    expect(projectsRefused('404')).toBe(false)
  })
})

describe('shouldRetryProjects', () => {
  it('never asks a host that refused a second time', () => {
    expect(shouldRetryProjects(0, http(404))).toBe(false)
  })

  it('tries once more after anything else, and then stops', () => {
    expect(shouldRetryProjects(0, http(500))).toBe(true)
    expect(shouldRetryProjects(1, http(500))).toBe(false)
    expect(shouldRetryProjects(0, new Error('Network request failed'))).toBe(true)
    expect(shouldRetryProjects(1, new Error('Network request failed'))).toBe(false)
  })
})

describe('pickCurrentProject', () => {
  const projects = [project('general'), project('p-1'), project('p-2')]

  it('is the stored pick while that project exists', () => {
    expect(pickCurrentProject(projects, 'p-2')?.id).toBe('p-2')
  })

  it('falls back to the default project when nothing is stored', () => {
    expect(pickCurrentProject(projects, undefined)?.id).toBe('general')
    expect(pickCurrentProject(projects, null)?.id).toBe('general')
    expect(pickCurrentProject(projects, '')?.id).toBe('general')
  })

  it('falls back to the default project when the stored one was deleted elsewhere', () => {
    expect(pickCurrentProject(projects, 'p-gone')?.id).toBe('general')
  })

  it('finds the default project wherever it sits in the list', () => {
    expect(pickCurrentProject([project('p-1'), project('general')], 'p-gone')?.id).toBe('general')
  })

  it('takes the first project from a list with no default, and nothing from an empty one', () => {
    expect(pickCurrentProject([project('p-1'), project('p-2')], 'p-gone')?.id).toBe('p-1')
    expect(pickCurrentProject([], 'p-1')).toBeNull()
  })
})

describe('the cached list after a change', () => {
  const projects = [project('general', { updatedAt: 50 }), project('p-1', { updatedAt: 30 }), project('p-2', { updatedAt: 20 })]

  it('puts a new project after the default one, ahead of older ones', () => {
    expect(withProject(projects, project('p-3', { updatedAt: 40 })).map(row => row.id)).toEqual(['general', 'p-3', 'p-1', 'p-2'])
  })

  it('replaces a changed project in place of its old row, and moves it up', () => {
    const next = withProject(projects, project('p-2', { name: 'Renamed', updatedAt: 60 }))

    expect(next.map(row => row.id)).toEqual(['general', 'p-2', 'p-1'])
    expect(next[1].name).toBe('Renamed')
  })

  it('keeps the default project first however recently another changed', () => {
    expect(withProject(projects, project('general', { sessionId: 's1', updatedAt: 1 }))[0]).toMatchObject({ id: 'general', sessionId: 's1' })
  })

  it('removes a deleted project and nothing else', () => {
    expect(withoutProject(projects, 'p-1').map(row => row.id)).toEqual(['general', 'p-2'])
    expect(withoutProject(projects, 'p-gone')).toHaveLength(3)
  })
})

describe('orderProjects', () => {
  it('draws the default project first, then the most recently changed', () => {
    const ordered = orderProjects([
      project('p-old', { updatedAt: 10 }),
      project('p-new', { updatedAt: 30 }),
      project('general', { updatedAt: 1 }),
      project('p-mid', { updatedAt: 20 })
    ])

    expect(ordered.map(row => row.id)).toEqual(['general', 'p-new', 'p-mid', 'p-old'])
  })

  it('breaks a tie by id, so the list does not reshuffle between reads', () => {
    const a = orderProjects([project('p-b', { updatedAt: 5 }), project('p-a', { updatedAt: 5 })])
    const b = orderProjects([project('p-a', { updatedAt: 5 }), project('p-b', { updatedAt: 5 })])

    expect(a.map(row => row.id)).toEqual(['p-a', 'p-b'])
    expect(b.map(row => row.id)).toEqual(['p-a', 'p-b'])
  })

  it('does not reorder the list it was given', () => {
    const given = [project('p-1', { updatedAt: 1 }), project('general')]

    orderProjects(given)

    expect(given.map(row => row.id)).toEqual(['p-1', 'general'])
  })
})

describe('cleanProjectName', () => {
  it('trims, and drops control characters', () => {
    expect(cleanProjectName('  Kitchen\u0000 remodel\n ')).toBe('Kitchen remodel')
  })

  it('refuses a name with nothing in it', () => {
    expect(cleanProjectName('')).toBeNull()
    expect(cleanProjectName('  \n\t ')).toBeNull()
  })

  it('allows sixty characters and refuses sixty-one', () => {
    expect(cleanProjectName('x'.repeat(60))).toBe('x'.repeat(60))
    expect(cleanProjectName('x'.repeat(61))).toBeNull()
  })
})
