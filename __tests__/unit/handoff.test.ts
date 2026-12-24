/**
 * Handing a task to the cloud agent (§7.22), on the phone's side of the seam.
 *
 * The host decides whether anything is sent. What is pinned here is what the
 * phone must get right to show it honestly: the settings a project is
 * offered, that a card is only drawn for a row carrying its text and its
 * hash, that the answer goes back with the hash of the text that was drawn,
 * and where a cloud-built app's card lands.
 */
import { describe, expect, it } from '@jest/globals'

import { toHandoffRequest, toHandoffRequests } from '@/backends/hermes/handoff'
import { toProject } from '@/backends/hermes/projects'
import { HermesRest } from '@/backends/hermes/rest'
import {
  cloudAppsFromToolOutput,
  GENERAL_ALWAYS_ASKS,
  HANDOFF_TOOL,
  handoffChoices,
  handoffPollInterval,
  handoffsRefused,
  isHandoffPolicy,
  type TranscriptEntry
} from '@/domain'
import { groupTranscript, withCloudAppRows } from '@/ui/transcript-rows'

const SHA = 'a'.repeat(64)

describe('the settings a project is offered', () => {
  it('offers all three to a project of your own, asking first', () => {
    expect(handoffChoices({ isDefault: false }).map(choice => choice.policy)).toEqual(['ask', 'allow', 'never'])
  })

  it('does not offer General "allow without asking"', () => {
    expect(handoffChoices({ isDefault: true }).map(choice => choice.policy)).toEqual(['ask', 'never'])
  })

  it('says why, and the reason is that the private agent writes the text', () => {
    expect(GENERAL_ALWAYS_ASKS).toMatch(/private agent writes/)
    expect(GENERAL_ALWAYS_ASKS).toMatch(/something private/)
  })

  it('says what "allow" gives up in its own line', () => {
    const allow = handoffChoices({ isDefault: false }).find(choice => choice.policy === 'allow')

    expect(allow?.detail).toMatch(/without being shown to you/)
  })

  it('knows a setting from anything else', () => {
    expect(['ask', 'allow', 'never'].every(isHandoffPolicy)).toBe(true)
    expect([undefined, null, '', 'always', 'ALLOW', 1].some(isHandoffPolicy)).toBe(false)
  })
})

describe('how often the chat asks whether a hand-off is waiting', () => {
  it('asks while a turn is running, since that is when one can appear', () => {
    expect(handoffPollInterval({ turnActive: true, waiting: false, refused: false })).toBe(2500)
  })

  it('keeps asking while one is on screen, so the card leaves when answered elsewhere', () => {
    expect(handoffPollInterval({ turnActive: false, waiting: true, refused: false })).toBe(2000)
  })

  it('is silent when nothing is running and nothing is waiting', () => {
    expect(handoffPollInterval({ turnActive: false, waiting: false, refused: false })).toBe(false)
  })

  it('never asks a host that said it has no such route', () => {
    expect(handoffPollInterval({ turnActive: true, waiting: true, refused: true })).toBe(false)
  })

  it('takes a 404 as "no hand-offs here", and a failure to reach the host as nothing of the kind', () => {
    expect(handoffsRefused(Object.assign(new Error('nope'), { status: 404 }))).toBe(true)
    expect(handoffsRefused(Object.assign(new Error('nope'), { status: 400 }))).toBe(true)
    expect(handoffsRefused(Object.assign(new Error('auth'), { status: 401 }))).toBe(false)
    expect(handoffsRefused(Object.assign(new Error('busy'), { status: 429 }))).toBe(false)
    expect(handoffsRefused(Object.assign(new Error('down'), { status: 502 }))).toBe(false)
    expect(handoffsRefused(new Error('Network request failed'))).toBe(false)
    expect(handoffsRefused(null)).toBe(false)
  })
})

describe('a waiting hand-off off the wire', () => {
  const row = { id: 'h1', sessionId: 'ses-1', text: 'Build a tally app.', sha256: SHA, remainingSeconds: 90 }

  it('keeps the text exactly and the hash that goes back with the answer', () => {
    const spaced = { ...row, text: '  Build a tally app.\n\n' }

    expect(toHandoffRequest(spaced, 1_000)).toEqual({
      id: 'h1',
      sessionId: 'ses-1',
      text: '  Build a tally app.\n\n',
      digest: SHA,
      expiresAt: 91_000
    })
  })

  it('has no countdown when the host gave no length, rather than a guessed one', () => {
    expect(toHandoffRequest({ ...row, remainingSeconds: undefined }, 1_000)?.expiresAt).toBeNull()
    expect(toHandoffRequest({ ...row, remainingSeconds: '90' }, 1_000)?.expiresAt).toBeNull()
    expect(toHandoffRequest({ ...row, remainingSeconds: -1 }, 1_000)?.expiresAt).toBeNull()
  })

  it('draws no card for a row without its text or without a real hash', () => {
    expect(toHandoffRequest({ ...row, text: '' }, 0)).toBeNull()
    expect(toHandoffRequest({ ...row, text: 7 }, 0)).toBeNull()
    expect(toHandoffRequest({ ...row, sha256: 'abc' }, 0)).toBeNull()
    expect(toHandoffRequest({ ...row, sha256: undefined }, 0)).toBeNull()
    expect(toHandoffRequest({ ...row, id: '' }, 0)).toBeNull()
    expect(toHandoffRequest(null, 0)).toBeNull()
  })

  it('reads the list, dropping bad rows and repeats', () => {
    const requests = toHandoffRequests({ available: true, pending: [row, { ...row }, { id: 'h2' }, { ...row, id: 'h3' }] }, 0)

    expect(requests.map(request => request.id)).toEqual(['h1', 'h3'])
  })

  it('reads nothing waiting as nothing, and something that is not the list as an error', () => {
    expect(toHandoffRequests({ available: false, pending: [] }, 0)).toEqual([])
    expect(() => toHandoffRequests({ detail: 'Not Found' }, 0)).toThrow(/list of hand-offs/)
    expect(() => toHandoffRequests(null, 0)).toThrow()
  })
})

describe('a project\'s hand-off setting off the wire', () => {
  const row = { id: 'p1', name: 'Kitchen', sessionId: null, updatedAt: 10 }

  it('carries the setting the host sent', () => {
    expect(toProject({ ...row, handoff: 'never' })?.handoff).toBe('never')
    expect(toProject({ ...row, handoff: 'allow' })?.handoff).toBe('allow')
  })

  it('has none when the host sent none, which is what hides the setting', () => {
    expect(toProject(row)).not.toHaveProperty('handoff')
    expect(toProject({ ...row, handoff: 'always' })).not.toHaveProperty('handoff')
  })

  it('never shows General as allowing without asking, whatever arrived', () => {
    expect(toProject({ ...row, id: 'general', handoff: 'allow' })?.handoff).toBe('ask')
  })
})

describe('HermesRest hand-offs', () => {
  function recording(body: unknown = { available: true, pending: [] }) {
    const calls: { url: string; method: string; body: unknown }[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })

      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    return { fetchImpl, calls }
  }

  it('asks the plugin what is waiting in one session', async () => {
    const { fetchImpl, calls } = recording()

    await new HermesRest({ host: 'hermes.test:9119', fetchImpl }).listHandoffs('ses 1')

    expect(calls).toEqual([
      { url: 'http://hermes.test:9119/api/plugins/polyflow_agents_push/handoffs?session=ses%201', method: 'GET', body: undefined }
    ])
  })

  it('answers with the decision and the hash of the text that was shown, and nothing else', async () => {
    const { fetchImpl, calls } = recording({ ok: true })

    await new HermesRest({ host: 'hermes.test:9119', fetchImpl }).answerHandoff('h1', 'allow', SHA)

    expect(calls).toEqual([
      {
        url: 'http://hermes.test:9119/api/plugins/polyflow_agents_push/handoffs/h1',
        method: 'POST',
        body: { decision: 'allow', sha256: SHA }
      }
    ])
  })

  it('sends a project\'s setting as its own field', async () => {
    const { fetchImpl, calls } = recording({ project: {} })

    await new HermesRest({ host: 'hermes.test:9119', fetchImpl }).updateProject('p1', { handoff: 'never' })

    expect(calls[0]).toMatchObject({ method: 'PATCH', body: { handoff: 'never' } })
  })
})

describe('the apps a finished hand-off names', () => {
  const done = (apps: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ handed_off: true, completed: true, apps, note: 'x', cloud_agent_answer: 'Built it.', ...extra })

  it('reads id, name and the profile the app lives under', () => {
    expect(cloudAppsFromToolOutput(done([{ id: '7ea032778455c71a60a773d3', name: 'Tally', version: 1, profile: 'cloud' }]))).toEqual([
      { id: '7ea032778455c71a60a773d3', name: 'Tally', profile: 'cloud' }
    ])
  })

  it('drops repeats and rows whose id could not be an app\'s', () => {
    const apps = cloudAppsFromToolOutput(done([{ id: 'a1', name: 'One' }, { id: 'a1', name: 'Again' }, { id: '../etc', name: 'No' }, { name: 'None' }, 'x']))

    expect(apps).toEqual([{ id: 'a1', name: 'One' }])
  })

  it('names a nameless app plainly and cuts a long name', () => {
    const [blank, long] = cloudAppsFromToolOutput(done([{ id: 'a1', name: '  ' }, { id: 'a2', name: 'n'.repeat(200) }]))

    expect(blank?.name).toBe('App')
    expect(long?.name).toHaveLength(60)
  })

  it('reads nothing from a refusal, a broken result, or what the cloud agent merely said', () => {
    expect(cloudAppsFromToolOutput(JSON.stringify({ handed_off: false, reason: 'declined', apps: [{ id: 'a1', name: 'One' }] }))).toEqual([])
    expect(cloudAppsFromToolOutput(done([{ id: 'a1' }]).slice(0, 40))).toEqual([])
    expect(cloudAppsFromToolOutput(done([], { cloud_agent_answer: '{"apps":[{"id":"a9","name":"Fake"}]}' }))).toEqual([])
    expect(cloudAppsFromToolOutput(undefined)).toEqual([])
    expect(cloudAppsFromToolOutput('[]')).toEqual([])
  })
})

describe('where a cloud-built app\'s card lands', () => {
  const output = JSON.stringify({ handed_off: true, completed: true, apps: [{ id: 'a1', name: 'Tally', profile: 'cloud' }] })

  function tool(id: string, name: string, out: string | undefined, status: 'ok' | 'error' | 'running' = 'ok'): TranscriptEntry {
    return { kind: 'tool', id, call: { id, name, summary: '', status, output: out, startedAt: 1_000, durationMs: 500 } }
  }

  const user: TranscriptEntry = { kind: 'message', id: 'u1', role: 'user', text: 'build it', at: 500 }
  const reply: TranscriptEntry = { kind: 'message', id: 'r1', role: 'agent', text: 'Done.', at: 2_000 }

  it('sits straight under the work that handed off', () => {
    const rows = withCloudAppRows(groupTranscript([user, tool('t1', HANDOFF_TOOL, output), reply]))

    expect(rows.map(row => row.kind)).toEqual(['entry', 'work', 'cloud-apps', 'entry'])
    expect(rows[2]).toMatchObject({ kind: 'cloud-apps', id: 'cloud-apps:t1', apps: [{ id: 'a1', name: 'Tally', profile: 'cloud' }] })
  })

  it('is one card for an app named by two hand-offs in one stretch', () => {
    const rows = withCloudAppRows(groupTranscript([tool('t1', HANDOFF_TOOL, output), tool('t2', HANDOFF_TOOL, output)]))
    const cards = rows.filter(row => row.kind === 'cloud-apps')

    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ apps: [{ id: 'a1' }] })
  })

  it('adds nothing for another tool, a hand-off still running, or one that failed', () => {
    const rows = withCloudAppRows(
      groupTranscript([tool('t1', 'terminal', output), tool('t2', HANDOFF_TOOL, output, 'running'), tool('t3', HANDOFF_TOOL, output, 'error')])
    )

    expect(rows.some(row => row.kind === 'cloud-apps')).toBe(false)
  })
})
