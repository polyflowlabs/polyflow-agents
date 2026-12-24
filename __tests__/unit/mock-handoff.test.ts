/**
 * The demo agent's hand-offs (§7.22): the plugin's rules, so the card and the
 * setting built against the mock behave as they do against a real host.
 */
import { describe, expect, it, jest } from '@jest/globals'

import {
  createMockHandoffs,
  MOCK_HANDOFF_MS,
  mockHandoffResult,
  mockHandoffTask,
  policyForSession,
  wantsHandoff
} from '@/backends/mock/handoff'
import { createMockProjects } from '@/backends/mock/projects'
import { cloudAppsFromToolOutput, HANDOFF_TOOL, type SessionUpdate } from '@/domain'

jest.mock('expo-file-system', () => ({ File: class {} }))

// eslint-disable-next-line import/first
import { MockBackend } from '@/backends/mock'

function clock(start = 1_000_000) {
  let at = start

  return { now: () => at, tick: (ms = 1000) => (at += ms) }
}

describe('the demo agent\'s hand-offs', () => {
  it('waits until it is answered, and is listed only in its own session', async () => {
    const handoffs = createMockHandoffs()
    const { request, outcome } = handoffs.open('ses-1', 'Build a tally app.')

    expect(handoffs.list('ses-1')).toEqual([request])
    expect(handoffs.list('ses-2')).toEqual([])
    expect(request.text).toBe('Build a tally app.')

    handoffs.answer(request, 'allow')

    await expect(outcome).resolves.toBe('allow')
    expect(handoffs.list('ses-1')).toEqual([])
  })

  it('takes an answer once', async () => {
    const handoffs = createMockHandoffs()
    const { request, outcome } = handoffs.open('ses-1', 'Build a tally app.')

    handoffs.answer(request, 'deny')

    await expect(outcome).resolves.toBe('deny')
    expect(() => handoffs.answer(request, 'allow')).toThrow(/already answered/)
  })

  it('refuses an Allow that is about another text, and keeps waiting', () => {
    const handoffs = createMockHandoffs()
    const { request } = handoffs.open('ses-1', 'Build a tally app.')
    const other = handoffs.open('ses-2', 'Something else entirely.').request

    expect(other.digest).not.toBe(request.digest)
    expect(() => handoffs.answer({ id: request.id, digest: other.digest }, 'allow')).toThrow(/text changed/)
    expect(handoffs.list('ses-1')).toHaveLength(1)
  })

  it('lets "Not now" through without the hash, since nothing is sent by it', async () => {
    const handoffs = createMockHandoffs()
    const { request, outcome } = handoffs.open('ses-1', 'Build a tally app.')

    handoffs.answer({ id: request.id, digest: '' }, 'deny')

    await expect(outcome).resolves.toBe('deny')
  })

  it('ends the wait when the turn is stopped, in that session only', async () => {
    const handoffs = createMockHandoffs()
    const first = handoffs.open('ses-1', 'One.')
    const second = handoffs.open('ses-2', 'Two.')

    handoffs.stop('ses-1')

    await expect(first.outcome).resolves.toBe('stopped')
    expect(handoffs.list('ses-2')).toEqual([second.request])
  })

  it('runs out of time without sending', async () => {
    const time = clock()
    const handoffs = createMockHandoffs({ now: time.now })
    const { request, outcome } = handoffs.open('ses-1', 'One.')

    expect(request.expiresAt).toBe(time.now() + MOCK_HANDOFF_MS)

    time.tick(MOCK_HANDOFF_MS)

    expect(handoffs.list('ses-1')).toEqual([])
    await expect(outcome).resolves.toBe('stopped')
    expect(() => handoffs.answer(request, 'allow')).toThrow(/ran out of time/)
  })
})

describe('what the demo says and writes', () => {
  it('hands off only when asked to', () => {
    expect(wantsHandoff('ask the cloud agent to build a tally app')).toBe(true)
    expect(wantsHandoff('Hand this off please')).toBe(true)
    expect(wantsHandoff('what is the weather')).toBe(false)
  })

  it('writes a task that quotes the request, cut to a length', () => {
    const task = mockHandoffTask(`  build   a tally ${'x'.repeat(400)}`)

    expect(task).toContain('"build a tally x')
    expect(task.length).toBeLessThan(500)
  })

  it('gives a result the chat reads an app from only when it was allowed', () => {
    const apps = [{ id: 'demo-app', name: 'Tally' }]

    expect(cloudAppsFromToolOutput(mockHandoffResult('allow', apps))).toEqual(apps)
    expect(cloudAppsFromToolOutput(mockHandoffResult('deny', apps))).toEqual([])
    expect(JSON.parse(mockHandoffResult('deny'))).toMatchObject({ handed_off: false, reason: 'declined' })
    expect(JSON.parse(mockHandoffResult('never'))).toMatchObject({ handed_off: false, reason: 'never' })
    expect(JSON.parse(mockHandoffResult('stopped'))).toMatchObject({ handed_off: false, reason: 'stopped' })
  })
})

describe('which setting a session is under', () => {
  const projects = [
    { sessionId: 'ses-g', isDefault: true, handoff: 'allow' as const },
    { sessionId: 'ses-a', isDefault: false, handoff: 'allow' as const },
    { sessionId: 'ses-n', isDefault: false, handoff: 'never' as const },
    { sessionId: 'ses-x', isDefault: false }
  ]

  it('is the project\'s', () => {
    expect(policyForSession(projects, 'ses-a')).toBe('allow')
    expect(policyForSession(projects, 'ses-n')).toBe('never')
  })

  it('is "ask" for a session in no project, and for a project that never said', () => {
    expect(policyForSession(projects, 'ses-nowhere')).toBe('ask')
    expect(policyForSession(projects, 'ses-x')).toBe('ask')
  })

  it('is "ask" in General even if it somehow says allow', () => {
    expect(policyForSession(projects, 'ses-g')).toBe('ask')
  })
})

describe('the demo projects\' hand-off setting', () => {
  it('starts every project on "ask"', () => {
    const store = createMockProjects()

    expect(store.list().map(project => project.handoff)).toEqual(['ask', 'ask'])
    expect(store.create('Kitchen').handoff).toBe('ask')
  })

  it('changes a project\'s setting without moving it up the list', () => {
    const time = clock()
    const store = createMockProjects({ now: time.now })
    const made = store.create('Kitchen')

    time.tick()

    const changed = store.update(made.id, { handoff: 'allow' })

    expect(changed.handoff).toBe('allow')
    expect(changed.updatedAt).toBe(made.updatedAt)
  })

  it('refuses "allow" for General, and anything that is not a setting', () => {
    const store = createMockProjects()

    expect(() => store.update('general', { handoff: 'allow' })).toThrow(/always asks/)
    expect(store.update('general', { handoff: 'never' }).handoff).toBe('never')
    expect(() => store.update('general', { handoff: 'always' as never })).toThrow(/ask, allow or never/)
  })
})

describe('MockBackend hand-offs', () => {
  /** Wait for something the demo does on its own timers. */
  async function until<T>(read: () => Promise<T | undefined> | T | undefined, ms = 4000): Promise<T> {
    const deadline = Date.now() + ms

    for (;;) {
      const value = await read()

      if (value !== undefined) return value
      if (Date.now() > deadline) throw new Error('timed out')

      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }

  async function start(prompt: string) {
    const backend = new MockBackend({ seed: false })
    const sessionId = await backend.createSession({ title: 'New session' })
    const updates: SessionUpdate[] = []

    backend.subscribe(sessionId, update => updates.push(update))
    await backend.prompt(sessionId, [{ kind: 'text', text: prompt }])

    const finished = () => updates.find(update => update.kind === 'tool_call_update')

    return { backend, sessionId, updates, finished }
  }

  it('declares the capability', () => {
    expect(new MockBackend().capabilities.handoff).toBe(true)
  })

  it('finishes nothing until the person answers, then reports a refusal as one', async () => {
    const { backend, sessionId, updates, finished } = await start('ask the cloud agent to build a tally app')
    const request = await until(async () => (await backend.listHandoffs(sessionId))[0])

    expect(request.text).toContain('ask the cloud agent to build a tally app')
    expect(updates.some(update => update.kind === 'tool_call' && update.call.name === HANDOFF_TOOL)).toBe(true)
    expect(finished()).toBeUndefined()

    await backend.respondToHandoff(request, 'deny')

    const done = await until(finished)

    expect(done).toMatchObject({ status: 'ok' })
    expect(JSON.parse((done as { output: string }).output)).toMatchObject({ handed_off: false, reason: 'declined' })
    expect(await backend.listHandoffs(sessionId)).toEqual([])
  })

  it('names the app it built once allowed', async () => {
    const { backend, sessionId, finished } = await start('hand this off: a tally app')
    const request = await until(async () => (await backend.listHandoffs(sessionId))[0])

    await backend.respondToHandoff(request, 'allow')

    const done = await until(finished)

    expect(cloudAppsFromToolOutput((done as { output: string }).output)).toHaveLength(1)
  })

  it('does not ask in a project set to never, and sends nothing', async () => {
    const backend = new MockBackend({ seed: false })
    const sessionId = await backend.createSession({ title: 'New session' })
    const project = await backend.createProject('Kitchen')

    await backend.updateProject(project.id, { sessionId })
    await backend.updateProject(project.id, { handoff: 'never' })

    const updates: SessionUpdate[] = []

    backend.subscribe(sessionId, update => updates.push(update))
    await backend.prompt(sessionId, [{ kind: 'text', text: 'ask the cloud agent to build a tally app' }])

    const done = await until(() => updates.find(update => update.kind === 'tool_call_update'))

    expect(JSON.parse((done as { output: string }).output)).toMatchObject({ handed_off: false, reason: 'never' })
    expect(await backend.listHandoffs(sessionId)).toEqual([])
  })

  it('ends the wait when the turn is stopped', async () => {
    const { backend, sessionId, finished } = await start('ask the cloud agent to build a tally app')
    const request = await until(async () => (await backend.listHandoffs(sessionId))[0])

    await backend.cancel(sessionId)

    expect(await backend.listHandoffs(sessionId)).toEqual([])
    await expect(backend.respondToHandoff(request, 'allow')).rejects.toThrow(/already answered/)
    expect(finished()).toBeUndefined()
  })
})
