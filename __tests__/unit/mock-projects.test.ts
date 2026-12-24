/**
 * The demo agent's projects (§7.21): the same rules the plugin's store holds,
 * so what is built against the mock is true of a real host.
 */

import { describe, expect, it, jest } from '@jest/globals'

import { createMockProjects, MOCK_MAX_PROJECTS } from '@/backends/mock/projects'

// The demo backend reads a sent picture off disk through `expo-file-system`,
// whose native half is not here; nothing below sends one.
jest.mock('expo-file-system', () => ({ File: class {} }))

// eslint-disable-next-line import/first
import { MockBackend } from '@/backends/mock'

/** A clock that moves only when told to, so "more recently changed" is not a race. */
function clock(start = 1_000_000) {
  let at = start

  return { now: () => at, tick: (ms = 1000) => (at += ms) }
}

describe('the demo agent\'s projects', () => {
  it('remembers the conversations a project has had, current first', () => {
    const store = createMockProjects({ exampleSessionId: 'ses-1' })

    expect(store.list()[1].sessionIds).toEqual(['ses-1'])
    expect(store.update('p-homelab0', { sessionId: null }).sessionIds).toEqual(['ses-1'])
    expect(store.update('p-homelab0', { sessionId: 'ses-2' }).sessionIds).toEqual(['ses-2', 'ses-1'])
  })

  it('starts with General and one example, General first', () => {
    const projects = createMockProjects({ exampleSessionId: 'ses-1' }).list()

    expect(projects.map(project => project.name)).toEqual(['General', 'Homelab'])
    expect(projects[0]).toMatchObject({ id: 'general', isDefault: true, sessionId: null })
    expect(projects[1]).toMatchObject({ isDefault: false, sessionId: 'ses-1' })
  })

  it('has General alone when unseeded', () => {
    expect(createMockProjects({ seed: false }).list().map(project => project.id)).toEqual(['general'])
  })

  it('creates a project with a cleaned name, no session, listed after General', () => {
    const time = clock()
    const store = createMockProjects({ now: time.now })

    time.tick()

    const made = store.create('  Kitchen\n remodel ')

    expect(made).toMatchObject({ name: 'Kitchen remodel', sessionId: null, isDefault: false })
    expect(made.id).toMatch(/^p-[0-9a-f]{8}$/)
    expect(store.list().map(project => project.id)).toEqual(['general', made.id, 'p-homelab0'])
  })

  it('allows two projects with one name, under two ids', () => {
    const store = createMockProjects({ seed: false })

    expect(store.create('Twin').id).not.toBe(store.create('Twin').id)
  })

  it('refuses a name with nothing in it, or too much', () => {
    const store = createMockProjects({ seed: false })

    expect(() => store.create('   ')).toThrow()
    expect(() => store.create('x'.repeat(61))).toThrow()
    expect(store.list()).toHaveLength(1)
  })

  it('renames, and moves the project up', () => {
    const time = clock()
    const store = createMockProjects({ seed: false, now: time.now })
    const first = store.create('First')

    time.tick()
    store.create('Second')
    time.tick()

    const renamed = store.update(first.id, { name: 'Renamed' })

    expect(renamed.name).toBe('Renamed')
    expect(renamed.updatedAt).toBeGreaterThan(first.updatedAt)
    expect(store.list()[1].id).toBe(first.id)
  })

  it('points a project at a session, keeps it through a rename, and lets go of it', () => {
    const time = clock()
    const store = createMockProjects({ seed: false, now: time.now })
    const made = store.create('Kitchen')

    time.tick()

    const pointed = store.update(made.id, { sessionId: 'ses-9' })

    expect(pointed.sessionId).toBe('ses-9')
    expect(pointed.updatedAt).toBeGreaterThan(made.updatedAt)
    expect(store.update(made.id, { name: 'Bath' }).sessionId).toBe('ses-9')
    expect(store.update(made.id, { sessionId: null }).sessionId).toBeNull()
  })

  it('does not count a change that changes nothing', () => {
    const time = clock()
    const store = createMockProjects({ seed: false, now: time.now })
    const made = store.update(store.create('Kitchen').id, { sessionId: 'ses-9' })

    time.tick()

    expect(store.update(made.id, { sessionId: 'ses-9', name: 'Kitchen' }).updatedAt).toBe(made.updatedAt)
  })

  it('gives General a session like any other, but not another name', () => {
    const store = createMockProjects({ seed: false })

    expect(store.update('general', { sessionId: 'ses-1' })).toMatchObject({ name: 'General', sessionId: 'ses-1' })
    expect(() => store.update('general', { name: 'Mine' })).toThrow()
    expect(store.list()[0].name).toBe('General')
  })

  it('deletes a project, and refuses to delete General', () => {
    const store = createMockProjects({ seed: false })
    const made = store.create('Kitchen')

    store.remove(made.id)

    expect(store.list().map(project => project.id)).toEqual(['general'])
    expect(() => store.remove('general')).toThrow()
    expect(() => store.remove(made.id)).toThrow()
    expect(() => store.update(made.id, { name: 'x' })).toThrow()
  })

  it('stops at the ceiling, General included', () => {
    const store = createMockProjects({ seed: false })

    for (let index = 1; index < MOCK_MAX_PROJECTS; index += 1) store.create(`Project ${index}`)

    expect(store.list()).toHaveLength(MOCK_MAX_PROJECTS)
    expect(() => store.create('One too many')).toThrow(/50/)
  })
})

describe('MockBackend projects', () => {
  it('declares the capability and lists what it was seeded with', async () => {
    const backend = new MockBackend()
    const projects = await backend.listProjects()

    expect(backend.capabilities.projects).toBe(true)
    expect(projects[0]).toMatchObject({ id: 'general', isDefault: true, sessionId: null })
    expect(projects).toHaveLength(2)
  })

  it('opens its example project onto a session that exists', async () => {
    const backend = new MockBackend()
    const example = (await backend.listProjects()).find(project => !project.isDefault)
    const sessions = await backend.listSessions()

    expect(sessions.map(session => session.id)).toContain(example?.sessionId)
  })

  it('carries a project from created, to talking, to gone', async () => {
    const backend = new MockBackend({ seed: false })
    const made = await backend.createProject('Kitchen')
    const sessionId = await backend.createSession({ title: 'New session' })

    expect((await backend.updateProject(made.id, { sessionId })).sessionId).toBe(sessionId)

    await backend.deleteProject(made.id)

    expect((await backend.listProjects()).map(project => project.id)).toEqual(['general'])
    // Deleting a project is not deleting its conversation.
    expect((await backend.loadSession(sessionId)).missing).toBeUndefined()
  })

  it('says a session it has never heard of is missing, rather than failing the load', async () => {
    const transcript = await new MockBackend({ seed: false }).loadSession('ses-gone')

    expect(transcript.missing).toBe(true)
    expect(transcript.entries).toEqual([])
  })
})
