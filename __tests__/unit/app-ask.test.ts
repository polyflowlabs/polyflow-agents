/**
 * One question from an app to its agent (`docs/artifacts.md` §8.4): what
 * counts as the answer, and that a turn nobody is watching cannot get
 * anything approved.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'

import { askAgentOnce, ASK_TIMEOUT_MS, isAskError } from '@/apps/ask'
import { MAX_ANSWER_CHARS } from '@/apps/bridge'
import type { AgentBackend, SessionUpdate } from '@/domain'

/** The four calls `askAgentOnce` makes, recorded, with a way to speak as the host. */
function fakeBackend(options: { promptFails?: unknown } = {}) {
  const calls: string[] = []
  let sink: ((update: SessionUpdate) => void) | null = null

  const backend = {
    subscribe: (id: string, next: (update: SessionUpdate) => void) => {
      calls.push(`subscribe ${id}`)
      sink = next

      return () => {
        calls.push('unsubscribe')
        sink = null
      }
    },
    prompt: async (id: string, content: { kind: string; text?: string }[]) => {
      calls.push(`prompt ${id} ${content.map(block => block.text).join('')}`)

      if (options.promptFails !== undefined) throw options.promptFails

      return { images: [], status: 'started' }
    },
    cancel: async (id: string) => {
      calls.push(`cancel ${id}`)
    },
    respondToPermission: async (requestId: string, outcome: string, id?: string) => {
      calls.push(`permission ${requestId} ${outcome} ${id}`)
    },
    respondToClarify: async (requestId: string, answer: string) => {
      calls.push(`clarify ${requestId} ${answer}`)
    }
  }

  return { backend: backend as unknown as AgentBackend, calls, say: (update: unknown) => sink?.(update as SessionUpdate), listening: () => sink !== null }
}

describe('a question from an app', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('is sent as one turn of the session it was given, and answered with what the agent said', async () => {
    const { backend, calls, say, listening } = fakeBackend()
    const answer = askAgentOnce(backend, 'ses-app', 'Is 7 odd?')

    expect(calls).toEqual(['subscribe ses-app', 'prompt ses-app Is 7 odd?'])

    say({ kind: 'turn_started' })
    say({ kind: 'agent_message_chunk', text: 'Yes, ' })
    say({ kind: 'agent_message_chunk', text: '7 is odd. ' })
    say({ kind: 'turn_complete', stopReason: 'end_turn' })

    await expect(answer).resolves.toBe('Yes, 7 is odd.')
    expect(listening()).toBe(false)
    expect(calls).not.toContain('cancel ses-app')
  })

  it('takes a snapshot as the message so far, not as more of it', async () => {
    const { backend, say } = fakeBackend()
    const answer = askAgentOnce(backend, 's', 'q')

    say({ kind: 'agent_message_chunk', text: 'Ye' })
    say({ kind: 'agent_message_snapshot', text: 'Yes.' })
    say({ kind: 'turn_complete', stopReason: 'end_turn' })

    await expect(answer).resolves.toBe('Yes.')
  })

  it('keeps what was said before a tool ran', async () => {
    const { backend, say } = fakeBackend()
    const answer = askAgentOnce(backend, 's', 'q')

    say({ kind: 'agent_message_chunk', text: 'Looking.' })
    say({ kind: 'tool_call', call: { id: 't1' } })
    say({ kind: 'agent_message_snapshot', text: 'Found it.' })
    say({ kind: 'turn_complete', stopReason: 'end_turn' })

    await expect(answer).resolves.toBe('Looking.\n\nFound it.')
  })

  it('leaves the agent\'s thinking out of the answer', async () => {
    const { backend, say } = fakeBackend()
    const answer = askAgentOnce(backend, 's', 'q')

    say({ kind: 'agent_thought_chunk', text: 'The person keeps their keys in…' })
    say({ kind: 'agent_message_chunk', text: 'Odd.' })
    say({ kind: 'turn_complete', stopReason: 'end_turn' })

    await expect(answer).resolves.toBe('Odd.')
  })

  it('denies an approval the agent stops to ask for: nobody is there to see it', async () => {
    const { backend, calls, say } = fakeBackend()
    const answer = askAgentOnce(backend, 'ses-app', 'Delete the backups')

    say({ kind: 'permission_request', req: { id: 'perm-1' } })

    expect(calls).toContain('permission perm-1 deny ses-app')
    expect(calls.filter(call => call.startsWith('permission'))).toEqual(['permission perm-1 deny ses-app'])

    say({ kind: 'agent_message_chunk', text: 'I was not allowed to.' })
    say({ kind: 'turn_complete', stopReason: 'end_turn' })

    await expect(answer).resolves.toBe('I was not allowed to.')
  })

  it('tells a question from the agent that there is no one to answer', async () => {
    const { backend, calls, say } = fakeBackend()
    const answer = askAgentOnce(backend, 's', 'q')

    say({ kind: 'clarify_request', req: { id: 'clar-1' } })

    expect(calls.find(call => call.startsWith('clarify clar-1'))).toMatch(/No one is here/)

    say({ kind: 'turn_complete', stopReason: 'end_turn' })
    await expect(answer).resolves.toBe('')
  })

  it('fails, in words an app may hear, when the host reports an error', async () => {
    const { backend, say, listening } = fakeBackend()
    const answer = askAgentOnce(backend, 's', 'q')

    say({ kind: 'error', error: { message: 'connect ECONNREFUSED 192.168.1.20:11434' } })

    const error = await answer.catch((caught: unknown) => caught)

    expect(isAskError(error)).toBe(true)
    expect((error as Error).message).toBe('The agent could not answer.')
    expect((error as Error).message).not.toMatch(/192\.168/)
    expect(listening()).toBe(false)
  })

  it('fails when the turn ends any way but normally', async () => {
    const { backend, say } = fakeBackend()
    const cancelled = askAgentOnce(backend, 's', 'q')

    say({ kind: 'agent_message_chunk', text: 'Half an ans' })
    say({ kind: 'turn_complete', stopReason: 'cancelled' })

    await expect(cancelled).rejects.toThrow('The question was cancelled.')

    const refused = askAgentOnce(backend, 's', 'q')

    say({ kind: 'turn_complete', stopReason: 'refusal' })

    await expect(refused).rejects.toThrow('The agent could not answer.')
  })

  it('keeps an answer that ran out of room, when there is one', async () => {
    const { backend, say } = fakeBackend()
    const answer = askAgentOnce(backend, 's', 'q')

    say({ kind: 'agent_message_chunk', text: 'A long ans' })
    say({ kind: 'turn_complete', stopReason: 'max_tokens' })

    await expect(answer).resolves.toBe('A long ans')
  })

  it('does not say a failed send was the agent\'s word, so the screen can keep the host\'s text from the app', async () => {
    const { backend, listening } = fakeBackend({ promptFails: new Error('Network request failed: http://box.tail1234.ts.net:9119/api') })
    const error = await askAgentOnce(backend, 's', 'q').catch((caught: unknown) => caught)

    expect(isAskError(error)).toBe(false)
    expect(listening()).toBe(false)
  })

  it('cancels the turn and fails when the answer takes too long', async () => {
    const { backend, calls, say } = fakeBackend()
    const answer = askAgentOnce(backend, 'ses-app', 'q')
    const caught = answer.catch((error: unknown) => error)

    say({ kind: 'agent_message_chunk', text: 'Thinking' })
    jest.advanceTimersByTime(ASK_TIMEOUT_MS + 1)

    const error = await caught

    expect((error as Error).message).toBe('The agent took too long to answer.')
    expect(isAskError(error)).toBe(true)
    expect(calls).toContain('cancel ses-app')
    expect(calls).toContain('unsubscribe')
  })

  it('cancels the turn and fails when the app is closed', async () => {
    const { backend, calls } = fakeBackend()
    const abort = new AbortController()
    const answer = askAgentOnce(backend, 'ses-app', 'q', { signal: abort.signal })
    const caught = answer.catch((error: unknown) => error)

    abort.abort()

    expect(((await caught) as Error).message).toBe('The app was closed.')
    expect(calls).toContain('cancel ses-app')
  })

  it('sends nothing when the app was closed before it asked', async () => {
    const { backend, calls } = fakeBackend()
    const abort = new AbortController()

    abort.abort()

    await expect(askAgentOnce(backend, 'ses-app', 'q', { signal: abort.signal })).rejects.toThrow('The app was closed.')
    expect(calls.some(call => call.startsWith('prompt'))).toBe(false)
  })

  it('cuts an answer off at its limit, and gives up on one with no end', async () => {
    const { backend, say } = fakeBackend()
    const long = askAgentOnce(backend, 's', 'q')

    say({ kind: 'agent_message_chunk', text: 'x'.repeat(MAX_ANSWER_CHARS + 500) })
    say({ kind: 'turn_complete', stopReason: 'end_turn' })

    expect(await long).toHaveLength(MAX_ANSWER_CHARS)

    const { backend: second, calls, say: sayMore } = fakeBackend()
    const endless = askAgentOnce(second, 'ses-app', 'q').catch((error: unknown) => error)

    for (let index = 0; index < 3; index += 1) sayMore({ kind: 'agent_message_chunk', text: 'x'.repeat(MAX_ANSWER_CHARS) })

    expect(((await endless) as Error).message).toBe('The answer was too long.')
    expect(calls).toContain('cancel ses-app')
  })

  it('hears nothing after it has answered', async () => {
    const { backend, calls, say } = fakeBackend()
    const answer = askAgentOnce(backend, 's', 'q')

    say({ kind: 'agent_message_chunk', text: 'Done.' })
    say({ kind: 'turn_complete', stopReason: 'end_turn' })
    say({ kind: 'permission_request', req: { id: 'late' } })

    await expect(answer).resolves.toBe('Done.')
    expect(calls.some(call => call.startsWith('permission'))).toBe(false)
  })
})
