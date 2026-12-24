/**
 * The backend that proves the seam without a host (§4).
 *
 * It is not a toy: it exercises every branch the Chat screen has to survive —
 * token-level streaming, a thinking block, a tool call that settles, an
 * approval that blocks the turn, usage ticks and cancellation. Running the app
 * against this is how the UI gets built before §11 host prep exists.
 */

import { File } from 'expo-file-system'

import {
  type AgentBackend,
  type AppManifest,
  type ApprovalPolicy,
  type Artifact,
  type ArtifactBytes,
  type ArtifactPage,
  type ArtifactQuery,
  type ArtifactShare,
  type ArtifactUpload,
  type ArtifactVersion,
  type Capabilities,
  type ConfigField,
  type ConnectionState,
  createObservable,
  type ContentBlock,
  type PromptResult,
  type DeliveryTarget,
  type ScheduledJob,
  type ScheduledJobDraft,
  type ScheduledJobRun,
  type ScheduledJobUpdate,
  type EventRecord,
  type HandoffDecision,
  type HandoffRequest,
  type McpServerStatus,
  type ModelOption,
  type ModelSwitch,
  type NewSessionOptions,
  type Observable,
  type PermissionOutcome,
  type Project,
  type ProjectPatch,
  type SessionId,
  type SessionQuery,
  type SessionSearchHit,
  type SessionSummary,
  type SessionTranscript,
  type SessionUpdate,
  type SkillSummary,
  type Unsubscribe,
} from '@/domain'

import { APP_QUESTION_MARK, DEMO_APP_ID, demoAppFile, demoAppManifest } from './demo-app'
import { DEMO_IMAGE_PNG_BASE64 } from './demo-image'
import {
  createMockHandoffs,
  HANDOFF_TOOL,
  mockHandoffReply,
  mockHandoffResult,
  mockHandoffTask,
  type MockHandoffs,
  policyForSession,
  wantsHandoff
} from './handoff'
import { createMockProjects, type MockProjects } from './projects'

export const MOCK_CAPABILITIES: Capabilities = {
  sessions: { search: true, rename: true, pin: true },
  settings: { schemaDriven: true, model: true, providers: false, sessionModel: true },
  extras: { cron: true, skills: true, mcp: true },
  approvals: { requests: true, policy: true },
  logs: { events: true },
  // Push-to-talk is exercisable against the mock; speech synthesis is not, and
  // says so rather than returning silence.
  media: { images: true, audioIn: true, audioOut: false },
  // There is no host to register with. The demo agent exists so the UI can be
  // built without one, and a fake "registered" would hide the only thing that
  // matters about push: whether a real device reached a real host.
  push: { register: false },
  // Kept in memory, so the Artifacts screen has something to draw and every
  // action on it — share, delete, the picture coming back — can be exercised.
  // One small app among them (`demo-app.ts`), so the runner can be seen too.
  artifacts: { store: true, share: true, apps: true },
  // In memory too, so home opens onto a project the way it does on a real host.
  projects: true,
  // And a cloud agent to hand to, in the same way: say "hand this off to the
  // cloud agent" and the card that asks first can be seen without a host.
  handoff: true
}

const MINUTE = 60_000

interface MockSession extends SessionSummary {
  transcript: SessionTranscript
}

function seedSessions(now: number): MockSession[] {
  const rows: Array<Omit<MockSession, 'transcript'> & { reply: string }> = [
    {
      id: 'ses-zfs',
      title: 'ZFS scrub on tank',
      preview: 'Waiting on your answer before destroying the stale snapshots',
      updatedAt: now - 2 * MINUTE,
      pinned: true,
      unread: true,
      model: 'sonnet-4.5',
      messageCount: 14,
      blockedOn: 'approval',
      reply: 'The scrub finished clean. 110 stale snapshots are left over from the failed replication.'
    },
    {
      id: 'ses-proxmox',
      title: 'Proxmox backup window',
      preview: 'Moved the nightly job to 03:15 so it stops overlapping the scrub',
      updatedAt: now - 48 * MINUTE,
      pinned: false,
      unread: false,
      model: 'sonnet-4.5',
      messageCount: 22,
      blockedOn: null,
      reply: 'Backup window moved to 03:15. The scrub now has a clear four-hour run.'
    },
    {
      id: 'ses-homeassistant',
      title: 'Home Assistant MCP is flapping',
      preview: 'Six reconnect attempts in the last hour, all ECONNREFUSED',
      updatedAt: now - 5 * 60 * MINUTE,
      pinned: false,
      unread: false,
      model: 'haiku-4.5',
      messageCount: 8,
      blockedOn: null,
      reply: 'The MCP server is refusing connections. Its container exited 12 minutes ago.'
    },
    {
      id: 'ses-scheduled',
      title: 'Scheduled screen',
      preview: 'The job list is in; a job the agent makes now shows under its message',
      updatedAt: now - 12 * MINUTE,
      pinned: false,
      unread: false,
      model: 'sonnet-4.5',
      messageCount: 6,
      blockedOn: null,
      reply:
        'The job list is in — tap a job for its runs, or pause it from the sheet. ' +
        'That leaves push notifications as the last thing that shipped.'
    }
  ]

  return rows.map(({ reply, ...summary }) => ({
    ...summary,
    transcript: {
      pendingApproval: null,
      pendingClarify: null,
      sessionId: summary.id,
      title: summary.title,
      model: summary.model,
      usage: { inputTokens: 18_400, outputTokens: 2_140, contextTokens: 18_400, costUsd: 0.21 },
      entries: [
        {
          kind: 'message',
          id: `${summary.id}-u1`,
          role: 'user',
          text: summary.title,
          at: summary.updatedAt - MINUTE
        },
        {
          kind: 'message',
          id: `${summary.id}-a1`,
          role: 'agent',
          text: reply,
          at: summary.updatedAt
        }
      ]
    }
  }))
}

const REPLY_TOKENS = [
  'Checked ',
  'the ',
  'pool ',
  'first — ',
  'tank ',
  'is ',
  'healthy, ',
  'no ',
  'read ',
  'or ',
  'checksum ',
  'errors. ',
  'The ',
  '110 ',
  'stale ',
  'snapshots ',
  'are ',
  'all ',
  'from ',
  'the ',
  'replication ',
  'that ',
  'failed ',
  'on ',
  'Tuesday.'
]

/** Wall-clock helper so the whole script can be sped up in tests. */
const tick = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export class MockBackend implements AgentBackend {
  readonly capabilities = MOCK_CAPABILITIES

  private readonly state = createObservable<ConnectionState>('idle')
  private readonly sinks = new Map<SessionId, Set<(u: SessionUpdate) => void>>()
  private readonly eventSinks = new Set<(record: EventRecord) => void>()
  private readonly cancelled = new Set<SessionId>()
  private sessions: MockSession[]
  /** Seeded on first use, so the constructor stays as it was. */
  private artifacts: Artifact[] | null = null
  /** What each artifact was titled before anyone renamed it — what a cleared name goes back to. */
  private readonly derivedTitles = new Map<string, string>()
  /** Bytes by id; an earlier version's under `<id>@<version>` (`versionKey`). */
  private readonly artifactBytes = new Map<string, Uint8Array>()
  private artifactVersions: Map<string, ArtifactVersion[]> | null = null
  /** What each app has kept, by app id and then key. JSON text, as a host would hold it. */
  private readonly appData = new Map<string, Map<string, string>>()
  private readonly projects: MockProjects
  private readonly handoffs: MockHandoffs = createMockHandoffs()
  private models: ModelOption[] = [
    { id: 'sonnet-4.5', provider: 'anthropic', selected: true },
    { id: 'opus-4.5', provider: 'anthropic', selected: false },
    { id: 'haiku-4.5', provider: 'anthropic', selected: false },
    { id: 'gpt-4o-mini', provider: 'openai', selected: false }
  ]

  /** Set false to skip the approval beat — used by the empty-agent fixture. */
  constructor(private readonly options: { withApproval?: boolean; seed?: boolean } = {}) {
    this.sessions = options.seed === false ? [] : seedSessions(Date.now())
    this.projects = createMockProjects({ seed: options.seed !== false, exampleSessionId: this.sessions[1]?.id ?? null })
  }

  get connectionState(): Observable<ConnectionState> {
    return this.state
  }

  async connect(): Promise<void> {
    this.state.set('connecting')
    await tick(180)
    this.state.set('open')
  }

  disconnect(): void {
    this.state.set('closed')
  }

  async listSessions(query?: SessionQuery): Promise<SessionSummary[]> {
    await tick(120)

    return this.sessions.map(({ transcript, ...summary }) => summary)
  }

  async createSession(opts: NewSessionOptions): Promise<SessionId> {
    const id = `ses-${Date.now().toString(36)}`
    const now = Date.now()

    this.sessions = [
      {
        id,
        title: opts.title ?? 'New session',
        preview: '',
        updatedAt: now,
        pinned: false,
        unread: false,
        model: opts.model ?? 'sonnet-4.5',
        messageCount: 0,
        blockedOn: null,
        transcript: {
          sessionId: id,
          title: opts.title ?? 'New session',
          model: opts.model ?? 'sonnet-4.5',
          entries: [],
          usage: null,
          pendingApproval: null,
          pendingClarify: null
        }
      },
      ...this.sessions
    ]

    return id
  }

  async loadSession(id: SessionId): Promise<SessionTranscript> {
    await tick(90)
    const session = this.sessions.find(row => row.id === id)

    // Not a failure: the host answered, and has nothing by that id. Said this
    // way so a project pointing here can let go of it (see `SessionTranscript`).
    if (!session) {
      return { sessionId: id, title: '', model: null, entries: [], usage: null, pendingApproval: null, pendingClarify: null, missing: true }
    }

    return session.transcript
  }

  async deleteSession(id: SessionId): Promise<void> {
    this.sessions = this.sessions.filter(session => session.id !== id)
  }

  async renameSession(id: SessionId, title: string): Promise<void> {
    const session = this.sessions.find(row => row.id === id)

    if (session) {
      session.title = title
      session.transcript.title = title
    }
  }

  async searchSessions(query: string): Promise<SessionSearchHit[]> {
    await tick(80)
    const needle = query.trim().toLowerCase()

    if (!needle) return []

    return this.sessions
      .filter(session => `${session.title} ${session.preview}`.toLowerCase().includes(needle))
      .map(session => {
        const snippet = session.preview || session.title
        const matchStart = Math.max(0, snippet.toLowerCase().indexOf(needle))

        return {
          sessionId: session.id,
          title: session.title,
          updatedAt: session.updatedAt,
          snippet,
          matchStart,
          matchEnd: matchStart + needle.length
        }
      })
  }

  async prompt(id: SessionId, content: ContentBlock[]): Promise<PromptResult> {
    this.cancelled.delete(id)
    const text = content.map(block => block.text ?? '').join(' ').trim()
    const session = this.sessions.find(row => row.id === id)

    if (session) {
      session.preview = text
      session.updatedAt = Date.now()
      session.messageCount += 1
    }

    // A question from an app gets a sentence, not the scripted turn.
    if (text.startsWith(APP_QUESTION_MARK)) void this.runAppTurn(id, text)
    // Asked to pass something to the cloud agent, the demo asks first (§7.22).
    else if (wantsHandoff(text)) void this.runHandoffTurn(id, text)
    else void this.runTurn(id)

    // The mock has no host to rename anything, so it answers with the names the
    // caller already knows. That is enough for the transcript-cache path to be
    // exercised without a server, which is the point of the mock (§4).
    return {
      images: content
        .filter(block => block.kind === 'image' && block.uri)
        .map(block => ({ name: block.name ?? 'image.jpg', sourceUri: block.uri as string })),
      status: 'started'
    }
  }

  async cancel(id: SessionId): Promise<void> {
    this.cancelled.add(id)
    this.handoffs.stop(id)
    this.emit(id, { kind: 'turn_complete', stopReason: 'cancelled' })
  }

  async respondToPermission(reqId: string, outcome: PermissionOutcome, sessionId?: SessionId): Promise<void> {
    if (!sessionId) return

    this.emit(sessionId, {
      kind: 'tool_call_update',
      id: 'call-zfs-destroy',
      status: outcome === 'deny' ? 'error' : 'ok',
      output: outcome === 'deny' ? 'Denied by the operator.' : 'destroyed 110 snapshots · freed 412G'
    })
    this.emit(sessionId, { kind: 'turn_complete', stopReason: 'end_turn' })
  }

  async respondToClarify(): Promise<void> {
    // Clarify is not part of the mock script yet.
  }

  subscribe(id: SessionId, sink: (u: SessionUpdate) => void): Unsubscribe {
    let sinks = this.sinks.get(id)

    if (!sinks) {
      sinks = new Set()
      this.sinks.set(id, sinks)
    }

    sinks.add(sink)

    return () => {
      sinks.delete(sink)

      if (sinks.size === 0) this.sinks.delete(id)
    }
  }

  subscribeEvents(sink: (record: EventRecord) => void): Unsubscribe {
    this.eventSinks.add(sink)

    return () => {
      this.eventSinks.delete(sink)
    }
  }

  async listEvents(limit = 200): Promise<EventRecord[]> {
    await tick(100)
    const now = Date.now()

    const rows: Array<[string, string, EventRecord['status'], number]> = [
      ['tool.complete', 'shell · zpool status · 412ms', 'ok', 2],
      ['approval.request', 'shell · zfs destroy -r tank/backup@repl-*', 'info', 3],
      ['cron.fired', 'nightly-backup · started', 'ok', 48],
      ['mcp.error', 'home-assistant · ECONNREFUSED', 'error', 61],
      ['session.resumed', 'Proxmox backup window', 'info', 92]
    ]

    return rows.slice(0, limit).map(([name, detail, status, minutesAgo], index) => ({
      id: `evt-${index}`,
      at: now - minutesAgo * MINUTE,
      name,
      detail,
      status,
      payload: { name, detail, mock: true }
    }))
  }

  async listMcpServers(): Promise<McpServerStatus[]> {
    await tick(90)

    return [
      { name: 'home-assistant', enabled: true, transport: 'stdio', toolCount: 9, tools: ['light', 'climate'] },
      { name: 'filesystem', enabled: true, transport: 'stdio', toolCount: 4, tools: ['read', 'write'] },
      { name: 'github', enabled: false, transport: 'http', toolCount: 0, tools: null }
    ]
  }

  async listSkills(): Promise<SkillSummary[]> {
    await tick(90)

    return [
      { name: 'zfs-maintenance', category: 'ops', description: 'Scrub, snapshot and prune tank', enabled: true, provenance: 'agent' },
      { name: 'proxmox', category: 'ops', description: 'Backup windows and VM lifecycle', enabled: true, provenance: 'hub' },
      { name: 'summarise', category: 'writing', description: 'Condense long output', enabled: false, provenance: 'bundled' }
    ]
  }

  async getModel(): Promise<string | null> {
    await tick(80)

    return 'sonnet-4.5'
  }

  async listModels(): Promise<ModelOption[]> {
    await tick(90)

    return this.models
  }

  async setModel(option: ModelOption): Promise<void> {
    this.models = this.models.map(model => ({ ...model, selected: model.id === option.id }))
  }

  async setSessionModel(_id: SessionId, option: ModelOption): Promise<ModelSwitch> {
    await tick(120)

    // Never deferred: the scripted turn is the only thing that streams here,
    // and a mock that reported a queued switch would be inventing a state the
    // screen could not then resolve.
    return { model: option.id, deferred: false, warning: '' }
  }

  private approvalPolicy: ApprovalPolicy = 'destructive'
  private config: ConfigField[] = [
    {
      key: 'agent.reasoning_effort',
      category: 'Agent',
      description: 'How much the agent thinks before answering.',
      type: 'select',
      options: ['low', 'medium', 'high'],
      value: 'medium'
    },
    {
      key: 'display.timestamps',
      category: 'Display',
      description: 'Show a timestamp on every message.',
      type: 'boolean',
      options: [],
      value: 'false'
    },
    {
      key: 'display.personality',
      category: 'Display',
      description: 'Which personality the agent answers in.',
      type: 'string',
      options: [],
      value: 'default'
    },
    {
      key: 'sessions.auto_archive_days',
      category: 'Sessions',
      description: 'Archive sessions untouched for this many days.',
      type: 'number',
      options: [],
      value: '30'
    }
  ]

  private scheduledJobs: ScheduledJob[] = [
    {
      id: 'nightly-backup',
      name: 'nightly backup',
      kind: 'prompt',
      schedule: 'every day at 03:15',
      scheduleExpr: '15 3 * * *',
      enabled: true,
      prompt:
        'Run the nightly backup: snapshot the tank pool, replicate to the offsite box, and report what changed. If replication lags more than a day behind, say so first.',
      script: null,
      skills: ['zfs-ops'],
      deliver: 'polyflow_agents_push',
      model: 'haiku-4.5',
      nextRunAt: Date.now() + 6 * 60 * MINUTE,
      lastRunAt: Date.now() - 18 * 60 * MINUTE,
      outcome: 'ok',
      lastError: null,
      lastDeliveryError: null,
      failureStreak: 0,
      contextFrom: []
    },
    {
      id: 'zfs-scrub',
      name: 'zfs scrub',
      kind: 'script',
      schedule: 'first Sunday of the month',
      scheduleExpr: '0 2 1-7 * 0',
      enabled: true,
      prompt: '',
      script: 'zfs-scrub.sh',
      skills: [],
      deliver: 'local',
      model: null,
      nextRunAt: Date.now() + 9 * 24 * 60 * MINUTE,
      lastRunAt: Date.now() - 3 * 24 * 60 * MINUTE,
      outcome: 'ok',
      lastError: null,
      lastDeliveryError: null,
      failureStreak: 0,
      contextFrom: []
    },
    {
      id: 'digest',
      name: 'morning digest',
      kind: 'prompt',
      schedule: 'weekdays at 07:00',
      scheduleExpr: '0 7 * * 1-5',
      enabled: false,
      prompt: 'Summarise overnight Home Assistant events and the backup report into five lines.',
      script: null,
      skills: [],
      deliver: 'polyflow_agents_push',
      model: 'haiku-4.5',
      nextRunAt: null,
      lastRunAt: Date.now() - 5 * 24 * 60 * MINUTE,
      outcome: 'failed',
      lastError: 'home-assistant MCP unreachable',
      lastDeliveryError: null,
      failureStreak: 3,
      contextFrom: ['nightly-backup']
    }
  ]

  /** Runs point at sessions the demo already has, so a tap opens a real transcript. */
  private scheduledRuns: Record<string, ScheduledJobRun[]> = {
    'nightly-backup': [
      {
        sessionId: 'ses-zfs',
        startedAt: Date.now() - 18 * 60 * MINUTE,
        endedAt: Date.now() - 17 * 60 * MINUTE,
        active: false,
        preview: 'Snapshot taken and replicated; 14 GB changed since yesterday.',
        messageCount: 6
      },
      {
        sessionId: 'ses-proxmox',
        startedAt: Date.now() - 42 * 60 * MINUTE,
        endedAt: Date.now() - 41 * 60 * MINUTE,
        active: false,
        preview: 'Snapshot taken; replication was already current.',
        messageCount: 4
      }
    ],
    digest: [
      {
        sessionId: 'ses-homeassistant',
        startedAt: Date.now() - 5 * 24 * 60 * MINUTE,
        endedAt: Date.now() - 5 * 24 * 60 * MINUTE + 20_000,
        active: false,
        preview: 'Could not reach the home-assistant MCP server.',
        messageCount: 3
      }
    ]
  }

  async getApprovalPolicy(): Promise<ApprovalPolicy> {
    await tick(60)

    return this.approvalPolicy
  }

  async setApprovalPolicy(policy: ApprovalPolicy): Promise<void> {
    this.approvalPolicy = policy
  }

  async listConfigFields(): Promise<ConfigField[]> {
    await tick(110)

    return this.config
  }

  async setConfigValue(key: string, value: string): Promise<void> {
    this.config = this.config.map(field => (field.key === key ? { ...field, value } : field))
  }

  async listScheduledJobs(): Promise<ScheduledJob[]> {
    await tick(100)

    return this.scheduledJobs
  }

  async listScheduledJobRuns(id: string): Promise<ScheduledJobRun[]> {
    await tick(80)

    return this.scheduledRuns[id] ?? []
  }

  async createScheduledJob(draft: ScheduledJobDraft): Promise<ScheduledJob> {
    await tick(120)

    const job: ScheduledJob = {
      id: `job-${Date.now().toString(36)}`,
      name: draft.name || draft.prompt.slice(0, 40),
      kind: 'prompt',
      schedule: draft.schedule,
      scheduleExpr: draft.schedule,
      enabled: true,
      prompt: draft.prompt,
      script: null,
      skills: draft.skills ?? [],
      deliver: draft.deliver || 'local',
      model: null,
      nextRunAt: Date.now() + 60 * MINUTE,
      lastRunAt: null,
      outcome: 'never',
      lastError: null,
      lastDeliveryError: null,
      failureStreak: 0,
      contextFrom: []
    }

    this.scheduledJobs = [...this.scheduledJobs, job]

    return job
  }

  async updateScheduledJob(id: string, update: ScheduledJobUpdate): Promise<ScheduledJob> {
    await tick(120)

    const current = this.scheduledJobs.find(job => job.id === id)

    if (!current) throw new Error('Job not found')

    const next: ScheduledJob = {
      ...current,
      ...(update.name !== undefined ? { name: update.name } : {}),
      ...(update.schedule !== undefined ? { schedule: update.schedule, scheduleExpr: update.schedule } : {}),
      ...(update.prompt !== undefined ? { prompt: update.prompt } : {}),
      ...(update.deliver !== undefined ? { deliver: update.deliver } : {}),
      ...(update.skills !== undefined ? { skills: update.skills } : {}),
      ...(update.contextFrom !== undefined ? { contextFrom: update.contextFrom } : {})
    }

    this.scheduledJobs = this.scheduledJobs.map(job => (job.id === id ? next : job))

    return next
  }

  async deleteScheduledJob(id: string): Promise<void> {
    await tick(80)
    this.scheduledJobs = this.scheduledJobs.filter(job => job.id !== id)
  }

  async setScheduledJobEnabled(id: string, enabled: boolean): Promise<void> {
    this.scheduledJobs = this.scheduledJobs.map(job =>
      job.id === id ? { ...job, enabled, nextRunAt: enabled ? Date.now() + 60 * MINUTE : null } : job
    )
  }

  async triggerScheduledJob(id: string): Promise<void> {
    const job = this.scheduledJobs.find(row => row.id === id)

    for (const sink of this.eventSinks) {
      sink({
        id: `cron-${Date.now()}`,
        at: Date.now(),
        name: 'cron.fired',
        detail: `${job?.name ?? id} · started`,
        status: 'ok',
        payload: { job: id, triggered: 'manually' }
      })
    }
  }

  async listDeliveryTargets(): Promise<DeliveryTarget[]> {
    await tick(60)

    return [
      { id: 'local', name: 'Local (save only)', ready: true, hint: null },
      { id: 'polyflow_agents_push', name: 'Polyflow Agents', ready: true, hint: null },
      { id: 'telegram', name: 'Telegram', ready: false, hint: 'TELEGRAM_HOME_CHANNEL' }
    ]
  }

  async registerPushDevice(): Promise<never> {
    throw new Error('The demo agent has no host to register a device with.')
  }

  async unregisterPushDevice(): Promise<never> {
    throw new Error('The demo agent has no host to register a device with.')
  }

  async transcribe(dataUrl: string, _mimeType: string): Promise<string> {
    await tick(700)

    // Clip length stands in for content: the mock cannot hear, so it answers
    // with something plausible rather than pretending to have understood.
    return dataUrl.length > 1000 ? 'Check the pool status and tell me if the scrub finished.' : 'Status?'
  }

  async speak(_text: string): Promise<{ dataUrl: string; mimeType: string }> {
    throw new Error('The mock agent has no voice.')
  }

  // --- Artifacts ----------------------------------------------------------

  private seededArtifacts(): Artifact[] {
    if (this.artifacts === null) {
      this.artifacts = this.options.seed === false ? [] : seedArtifacts(Date.now(), this.artifactBytes)

      for (const artifact of this.artifacts) this.derivedTitles.set(artifact.id, artifact.title)
    }

    return this.artifacts
  }

  async listArtifacts(query: ArtifactQuery = {}): Promise<ArtifactPage> {
    await tick(120)

    // A project's artifacts are those of every conversation it has had.
    const ofProject = query.projectId ? (this.projects.list().find(project => project.id === query.projectId)?.sessionIds ?? []) : null

    const all = this.seededArtifacts()
      .filter(
        artifact =>
          (!query.sessionId || artifact.sessionId === query.sessionId) &&
          (!ofProject || (artifact.sessionId != null && ofProject.includes(artifact.sessionId))) &&
          (!query.kind || artifact.kind === query.kind)
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
    const offset = query.offset ?? 0

    return { artifacts: all.slice(offset, offset + (query.limit ?? 50)), total: all.length }
  }

  async getArtifact(id: string): Promise<Artifact> {
    const hit = this.seededArtifacts().find(artifact => artifact.id === id)

    if (!hit) throw new Error('No such artifact.')

    return hit
  }

  private seededVersions(): Map<string, ArtifactVersion[]> {
    if (this.artifactVersions === null) {
      this.artifactVersions = this.options.seed === false ? new Map() : seedArtifactVersions(this.seededArtifacts(), this.artifactBytes)
    }

    return this.artifactVersions
  }

  async listArtifactVersions(id: string): Promise<ArtifactVersion[]> {
    await tick(120)
    await this.getArtifact(id)

    return this.seededVersions().get(id) ?? []
  }

  async readArtifact(id: string, version?: number): Promise<ArtifactBytes> {
    await tick(200)

    const artifact = await this.getArtifact(id)

    this.seededVersions()

    // An earlier version's bytes under their own key, like the host's `?v=`;
    // the current version, or no version, is the artifact's own.
    const kept = version !== undefined && version !== artifact.version ? this.artifactBytes.get(versionKey(id, version)) : undefined
    const bytes = kept ?? (version === undefined || version === artifact.version ? this.artifactBytes.get(id) : undefined)

    if (!bytes) throw new Error(kept === undefined && version !== undefined && version !== artifact.version ? 'That version was not kept.' : 'The demo agent lost the bytes for that artifact.')

    return { bytes, mimeType: artifact.mimeType }
  }

  async readArtifactThumbnail(id: string, version?: number): Promise<ArtifactBytes> {
    // The demo has no renderer. Pictures are their own thumbnail; everything
    // else is honestly a miss, which is what draws the glyph the real host
    // draws when it has no Pillow or `pdftoppm`.
    const artifact = await this.getArtifact(id)

    if (artifact.kind !== 'image') throw new Error('The demo agent renders no thumbnails.')

    return this.readArtifact(id, version)
  }

  async uploadArtifact(upload: ArtifactUpload): Promise<Artifact> {
    const base64 = upload.uri.startsWith('data:') ? upload.uri.slice(upload.uri.indexOf(',') + 1) : await new File(upload.uri).base64()
    const bytes = bytesFromBase64(base64)
    const rows = this.seededArtifacts()
    const now = Date.now()
    const existing = rows.find(row => row.origin === 'upload' && row.sessionId === upload.sessionId && row.name === upload.name)

    if (existing) {
      existing.updatedAt = now
      existing.version += 1
      existing.size = bytes.length
      this.artifactBytes.set(existing.id, bytes)

      return existing
    }

    const derived = titleFromName(upload.name)
    const artifact: Artifact = {
      id: `mock-upload-${now.toString(36)}`,
      name: upload.name,
      title: upload.title?.trim() || derived,
      titleCustom: Boolean(upload.title?.trim()),
      kind: upload.mimeType.startsWith('image/') ? 'image' : 'other',
      mimeType: upload.mimeType,
      size: bytes.length,
      sessionId: upload.sessionId,
      origin: 'upload',
      tool: null,
      sourcePath: null,
      createdAt: now,
      updatedAt: now,
      version: 1,
      share: null
    }

    rows.push(artifact)
    this.artifactBytes.set(artifact.id, bytes)
    this.derivedTitles.set(artifact.id, derived)

    return artifact
  }

  async renameArtifact(id: string, title: string | null): Promise<Artifact> {
    await tick(120)

    const artifact = await this.getArtifact(id)
    const given = title?.replace(/\s+/g, ' ').trim() ?? ''

    // Cleared, the artifact goes back under the name it had before anyone
    // typed one — the host re-reads its bytes; the demo remembers instead.
    artifact.title = given || this.derivedTitles.get(id) || titleFromName(artifact.name)
    artifact.titleCustom = given.length > 0

    return artifact
  }

  async deleteArtifact(id: string): Promise<void> {
    const rows = this.seededArtifacts()
    const index = rows.findIndex(artifact => artifact.id === id)

    if (index === -1) throw new Error('No such artifact.')

    for (const kept of this.seededVersions().get(id) ?? []) this.artifactBytes.delete(versionKey(id, kept.version))

    this.seededVersions().delete(id)

    rows.splice(index, 1)
    this.artifactBytes.delete(id)
  }

  async shareArtifact(id: string, options: { expiresInHours?: number } = {}): Promise<ArtifactShare> {
    const artifact = await this.getArtifact(id)
    const now = Date.now()
    const expiresAt = options.expiresInHours ? now + options.expiresInHours * 60 * 60 * 1000 : null

    // A live link keeps its token; only the expiry follows the request.
    artifact.share = artifact.share
      ? { ...artifact.share, expiresAt }
      : { url: `https://demo.polyflow.local/share/${now.toString(36)}`, expiresAt, createdAt: now }

    return artifact.share
  }

  async unshareArtifact(id: string): Promise<void> {
    const artifact = await this.getArtifact(id)

    artifact.share = null
  }

  // --- Apps ---------------------------------------------------------------

  /** The demo app, while its artifact is still there: deleting the artifact deletes the app. */
  private async demoApp(id: string): Promise<AppManifest> {
    const artifact = await this.getArtifact(id)

    if (id !== DEMO_APP_ID || artifact.kind !== 'app') throw new Error('No such app.')

    return { ...demoAppManifest(Date.now()), createdAt: artifact.createdAt, updatedAt: artifact.updatedAt }
  }

  async getApp(id: string): Promise<AppManifest> {
    await tick(120)

    return this.demoApp(id)
  }

  async readAppFile(id: string, _version: number, path: string): Promise<ArtifactBytes> {
    await tick(60)
    await this.demoApp(id)

    const bytes = demoAppFile(path)

    if (!bytes) throw new Error('No such file in this app.')

    return { bytes, mimeType: 'application/octet-stream' }
  }

  async listAppDataKeys(id: string): Promise<string[]> {
    await this.demoApp(id)

    return [...(this.appData.get(id)?.keys() ?? [])].sort()
  }

  async getAppData(id: string, key: string): Promise<unknown> {
    await tick(40)
    await this.demoApp(id)

    const text = this.appData.get(id)?.get(key)

    return text === undefined ? null : JSON.parse(text)
  }

  async setAppData(id: string, key: string, value: unknown): Promise<void> {
    await this.demoApp(id)

    const kept = this.appData.get(id) ?? new Map<string, string>()

    kept.set(key, JSON.stringify(value))
    this.appData.set(id, kept)
  }

  async deleteAppData(id: string, key: string): Promise<void> {
    await this.demoApp(id)
    this.appData.get(id)?.delete(key)
  }

  // --- Projects -----------------------------------------------------------

  async listProjects(): Promise<Project[]> {
    await tick(60)

    return this.projects.list()
  }

  async createProject(name: string): Promise<Project> {
    return this.projects.create(name)
  }

  async updateProject(id: string, patch: ProjectPatch): Promise<Project> {
    return this.projects.update(id, patch)
  }

  async deleteProject(id: string): Promise<void> {
    this.projects.remove(id)
  }

  // --- Hand-offs (§7.22) --------------------------------------------------

  async listHandoffs(sessionId: SessionId): Promise<HandoffRequest[]> {
    return this.handoffs.list(sessionId)
  }

  async respondToHandoff(request: HandoffRequest, decision: HandoffDecision): Promise<void> {
    this.handoffs.answer(request, decision)
  }

  private emit(id: SessionId, update: SessionUpdate): void {
    for (const sink of this.sinks.get(id) ?? []) sink(update)

    // Everything that happens in a turn is also an event — that is what makes
    // Activity and Logs live rather than a periodic poll.
    if (this.eventSinks.size) {
      for (const sink of this.eventSinks) sink(toEventRecord(update))
    }
  }

  private stopped(id: SessionId): boolean {
    return this.cancelled.has(id)
  }

  /** A turn for an app's question: a short answer, streamed, and nothing that needs a person. */
  private async runAppTurn(id: SessionId, text: string): Promise<void> {
    this.emit(id, { kind: 'turn_started' })
    await tick(500)
    if (this.stopped(id)) return

    const number = /number (-?\d+)/.exec(text)?.[1]
    const reply = number
      ? `${number} is ${Number(number) % 2 === 0 ? 'even' : 'odd'}, and the demo agent has nothing cleverer to say about it.`
      : 'The demo agent only has one thing to say to an app, and this is it.'

    for (const token of reply.match(/\S+\s*/g) ?? []) {
      this.emit(id, { kind: 'agent_message_chunk', text: token })
      await tick(40)
      if (this.stopped(id)) return
    }

    this.emit(id, { kind: 'turn_complete', stopReason: 'end_turn' })
  }

  /**
   * A turn that hands a task to the cloud agent: the tool call, the wait on
   * the person unless the project says otherwise, and what the agent says
   * either way. Nothing is "sent" before Allow, here as on a real host.
   */
  private async runHandoffTurn(id: SessionId, text: string): Promise<void> {
    this.emit(id, { kind: 'turn_started' })
    await tick(300)
    if (this.stopped(id)) return

    this.emit(id, { kind: 'agent_thought_chunk', text: 'This is not private and the cloud agent is better at it. Writing the task for it.' })
    await tick(400)
    if (this.stopped(id)) return

    const callId = `call-handoff-${Date.now().toString(36)}`
    const policy = policyForSession(this.projects.list(), id)

    this.emit(id, {
      kind: 'tool_call',
      call: { id: callId, name: HANDOFF_TOOL, summary: 'A task for the cloud agent', status: 'running', startedAt: Date.now() }
    })

    const outcome = policy === 'never' ? 'never' : policy === 'allow' ? 'allow' : await this.handoffs.open(id, mockHandoffTask(text)).outcome

    if (outcome === 'stopped' || this.stopped(id)) return

    // The cloud agent's work, which on a real host is minutes.
    if (outcome === 'allow') await tick(1500)
    if (this.stopped(id)) return

    this.emit(id, {
      kind: 'tool_call_update',
      id: callId,
      status: 'ok',
      // The demo's one app stands in for what the cloud agent built. It is
      // this agent's own here, so the card opens it where it is.
      output: mockHandoffResult(outcome, outcome === 'allow' ? [{ id: DEMO_APP_ID, name: 'Tally' }] : [])
    })

    for (const token of mockHandoffReply(outcome).match(/\S+\s*/g) ?? []) {
      this.emit(id, { kind: 'agent_message_chunk', text: token })
      await tick(40)
      if (this.stopped(id)) return
    }

    this.emit(id, { kind: 'turn_complete', stopReason: 'end_turn' })
  }

  /** The scripted turn: think → stream → tool → approval → settle. */
  private async runTurn(id: SessionId): Promise<void> {
    // What a real host does first, and what the pending row waits on.
    this.emit(id, { kind: 'turn_started' })
    await tick(300)
    if (this.stopped(id)) return

    for (const chunk of ['Reading the pool status', ' and the snapshot list']) {
      this.emit(id, { kind: 'agent_thought_chunk', text: chunk })
      await tick(220)
      if (this.stopped(id)) return
    }

    this.emit(id, {
      kind: 'tool_call',
      call: {
        id: 'call-zpool-status',
        name: 'shell',
        summary: 'zpool status tank',
        status: 'running',
        startedAt: Date.now()
      }
    })

    await tick(700)
    if (this.stopped(id)) return

    this.emit(id, {
      kind: 'tool_call_update',
      id: 'call-zpool-status',
      status: 'ok',
      output: '  pool: tank\n state: ONLINE\n  scan: scrub repaired 0B in 03:41:12'
    })

    for (const token of REPLY_TOKENS) {
      this.emit(id, { kind: 'agent_message_chunk', text: token })
      await tick(45)
      if (this.stopped(id)) return
    }

    this.emit(id, {
      kind: 'usage',
      usage: { inputTokens: 18_412, outputTokens: 2_207, contextTokens: 18_412, costUsd: 0.22 }
    })

    if (this.options.withApproval === false) {
      this.emit(id, { kind: 'turn_complete', stopReason: 'end_turn' })

      return
    }

    await tick(400)
    if (this.stopped(id)) return

    this.emit(id, {
      kind: 'tool_call',
      call: {
        id: 'call-zfs-destroy',
        name: 'shell',
        summary: 'zfs destroy -r tank/backup@repl-*',
        status: 'pending',
        startedAt: Date.now(),
        held: true
      }
    })

    this.emit(id, {
      kind: 'permission_request',
      req: {
        id: 'req-1',
        sessionId: id,
        tool: 'shell',
        command: 'zfs destroy -r tank/backup@repl-2026-08-11',
        description:
          'This permanently removes 110 snapshots on hermes. Nothing else references them, and the data they hold cannot be recovered afterwards.',
        sudo: true,
        allowPermanent: true,
        // Hermes's own default, so the mock exercises the countdown and the
        // expiry the real host enforces rather than only the null path.
        expiresAt: Date.now() + 300_000
      }
    })
  }
}

/** A normalised update, described the way the event log wants it. */
function toEventRecord(update: SessionUpdate): EventRecord {
  const at = Date.now()
  const base = { id: `${update.kind}-${at}-${Math.trunc(Math.random() * 1e6)}`, at }

  switch (update.kind) {
    case 'tool_call':
      return { ...base, name: 'tool.start', detail: `${update.call.name} · ${update.call.summary}`, status: 'info', payload: update.call }
    case 'tool_call_update':
      return {
        ...base,
        name: 'tool.complete',
        detail: `${update.id} · ${update.status}`,
        status: update.status === 'error' ? 'error' : 'ok',
        payload: update
      }
    case 'permission_request':
      return { ...base, name: 'approval.request', detail: update.req.command, status: 'info', payload: update.req }
    case 'turn_complete':
      return { ...base, name: 'message.complete', detail: update.stopReason, status: 'ok', payload: update }
    case 'error':
      return { ...base, name: 'error', detail: update.error.message, status: 'error', payload: update.error }
    case 'usage':
      return { ...base, name: 'session.usage', detail: `${update.usage.outputTokens} out`, status: 'info', payload: update.usage }
    case 'event':
      return update.record
    default:
      return { ...base, name: update.kind, detail: '', status: 'info', payload: update }
  }
}

function bytesFromBase64(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), character => character.charCodeAt(0))
}

function bytesFromText(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

/**
 * What the demo agent has produced: one of each kind the screen draws, a
 * rewrite with a version count, a picture the phone sent, and a live share.
 * The bytes go into `store` so the detail screen can actually open them.
 */
function seedArtifacts(now: number, store: Map<string, Uint8Array>): Artifact[] {
  const rows: (Artifact & { bytes: Uint8Array })[] = [
    {
      id: 'mock-art-report',
      name: 'scrub-report.md',
      title: 'Scrub report — tank',
      titleCustom: false,
      kind: 'document',
      mimeType: 'text/markdown',
      size: 0,
      sessionId: 'ses-zfs',
      origin: 'agent',
      tool: 'write_file',
      sourcePath: '/home/agent/reports/scrub-report.md',
      // Between the question and the reply in `ses-zfs`, where its card belongs.
      createdAt: now - 3 * MINUTE + 20_000,
      updatedAt: now - 2 * MINUTE - 10_000,
      version: 3,
      share: { url: 'https://demo.polyflow.local/share/k3v9x1', expiresAt: null, createdAt: now - 20 * MINUTE },
      bytes: bytesFromText(
        '# Scrub report — tank\n\n' +
          '- Scrub finished clean in 3h 41m\n' +
          '- 110 stale snapshots from the failed replication\n' +
          '- 412G reclaimable once they are destroyed\n\n' +
          'Waiting on approval before touching anything.\n'
      )
    },
    {
      id: 'mock-art-timeline',
      name: 'recovery-timeline.html',
      title: 'Recovery timeline',
      titleCustom: false,
      kind: 'document',
      mimeType: 'text/html',
      size: 0,
      sessionId: 'ses-zfs',
      origin: 'agent',
      tool: 'write_file',
      sourcePath: '/home/agent/reports/recovery-timeline.html',
      // One row after the report it illustrates, so the strip reads in order.
      createdAt: now - 2 * MINUTE - 30_000,
      updatedAt: now - 2 * MINUTE - 20_000,
      version: 1,
      share: null,
      bytes: bytesFromText(
        '<!doctype html>\n' +
          '<html>\n' +
          '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Recovery timeline</title>\n' +
          '<style>\n' +
          '  body { font-family: system-ui, sans-serif; margin: 24px; color: #111827; background: #fafafa; }\n' +
          '  h1 { font-size: 20px; } h2 { font-size: 15px; margin-top: 28px; }\n' +
          '  ol { line-height: 1.7; } li { margin-bottom: 6px; }\n' +
          '  .note { background: #eef2ff; border-left: 3px solid #4f46e5; padding: 10px 14px; margin-top: 24px; font-size: 14px; }\n' +
          '</style></head>\n' +
          '<body>\n' +
          '<h1>Recovery timeline — tank</h1>\n' +
          '<ol><li>Scrub finished clean in 3h 41m</li><li>110 stale snapshots queued</li><li>412G reclaimable after destroy</li></ol>\n' +
          '<h2>Next</h2>\n' +
          '<div class="note">Waiting on approval before touching anything. The destroy step is the point of no return.</div>\n' +
          '</body></html>\n'
      )
    },
    {
      id: 'mock-art-pool',
      name: 'pool-layout.png',
      title: 'Pool layout',
      titleCustom: false,
      kind: 'image',
      mimeType: 'image/png',
      size: 0,
      sessionId: 'ses-zfs',
      origin: 'agent',
      tool: 'image_generate',
      sourcePath: '/home/agent/.hermes/image_cache/pool-layout.png',
      createdAt: now - 2 * MINUTE - 30_000,
      updatedAt: now - 2 * MINUTE - 30_000,
      version: 1,
      share: null,
      bytes: bytesFromBase64(DEMO_IMAGE_PNG_BASE64)
    },
    {
      id: 'mock-art-window',
      name: 'backup-window.sh',
      title: 'Backup window',
      titleCustom: false,
      kind: 'code',
      mimeType: 'application/x-sh',
      size: 0,
      sessionId: 'ses-proxmox',
      origin: 'agent',
      tool: 'write_file',
      sourcePath: '/etc/cron.d/backup-window.sh',
      createdAt: now - 48 * MINUTE - 20_000,
      updatedAt: now - 48 * MINUTE - 20_000,
      version: 1,
      share: null,
      bytes: bytesFromText('#!/bin/sh\n# Nightly backup, moved clear of the scrub.\n15 3 * * * root /usr/local/bin/pve-backup --all\n')
    },
    {
      id: 'mock-art-reconnects',
      name: 'reconnects.json',
      title: 'Reconnects',
      titleCustom: false,
      kind: 'data',
      mimeType: 'application/json',
      size: 0,
      sessionId: 'ses-homeassistant',
      origin: 'agent',
      tool: 'write_file',
      sourcePath: '/home/agent/reconnects.json',
      createdAt: now - 5 * 60 * MINUTE - 20_000,
      updatedAt: now - 5 * 60 * MINUTE - 20_000,
      version: 1,
      share: null,
      bytes: bytesFromText(JSON.stringify({ attempts: 6, lastError: 'ECONNREFUSED', container: 'exited' }, null, 2) + '\n')
    },
    {
      id: 'mock-art-photo',
      name: 'upload_20260907_132822_1.png',
      title: 'Sent picture',
      titleCustom: false,
      kind: 'image',
      mimeType: 'image/png',
      size: 0,
      sessionId: 'ses-scheduled',
      origin: 'upload',
      tool: null,
      sourcePath: null,
      createdAt: now - 3 * 60 * MINUTE,
      updatedAt: now - 3 * 60 * MINUTE,
      version: 1,
      share: null,
      bytes: bytesFromBase64(DEMO_IMAGE_PNG_BASE64)
    },
    {
      // An app is listed as an artifact whose bytes are its manifest, the way
      // the host files one (`docs/artifacts.md` §8.2).
      id: DEMO_APP_ID,
      name: 'Tally.app.json',
      title: 'Tally',
      titleCustom: true,
      kind: 'app',
      mimeType: 'application/vnd.polyflow.app+json',
      size: 0,
      sessionId: 'ses-proxmox',
      origin: 'agent',
      tool: 'app_create',
      sourcePath: null,
      createdAt: now - 26 * MINUTE,
      updatedAt: now - 26 * MINUTE,
      version: 1,
      share: null,
      bytes: bytesFromText(JSON.stringify(demoAppManifest(now)))
    }
  ]

  return rows.map(({ bytes, ...artifact }) => {
    store.set(artifact.id, bytes)

    return { ...artifact, size: bytes.length }
  })
}

function versionKey(id: string, version: number): string {
  return `${id}@${version}`
}

/**
 * The filename as a person would say it — the host's rule for a file that
 * does not name itself (`docs/artifacts.md` §4.3), so an upload titled here
 * reads the way one titled there does.
 */
function titleFromName(name: string): string {
  const stem = name.replace(/\.[^.]*$/, '')

  if (/^upload_\d{8}_\d{6}(?:_\d+)?$/.test(stem)) return 'Sent picture'

  const words = stem.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()

  return words ? words[0].toUpperCase() + words.slice(1) : 'Artifact'
}

/**
 * The drafts behind the one rewritten artifact: the scrub report is at
 * version 3, so two earlier ones — the way the host keeps what a rewrite
 * replaced (`docs/artifacts.md` §4.2). Newest first, like the route.
 */
function seedArtifactVersions(artifacts: Artifact[], store: Map<string, Uint8Array>): Map<string, ArtifactVersion[]> {
  const report = artifacts.find(artifact => artifact.id === 'mock-art-report')
  const versions = new Map<string, ArtifactVersion[]>()

  if (!report) return versions

  // Each draft was written when the one before it was replaced, and the
  // last replaced when the report was last updated.
  const drafts: { version: number; createdAt: number; archivedAt: number; text: string }[] = [
    {
      version: 2,
      createdAt: report.createdAt + 10_000,
      archivedAt: report.updatedAt,
      text:
        '# Scrub report — tank\n\n' +
        '- Scrub finished clean in 3h 41m\n' +
        '- 110 stale snapshots from the failed replication\n\n' +
        'Still totting up what is reclaimable.\n'
    },
    {
      version: 1,
      createdAt: report.createdAt,
      archivedAt: report.createdAt + 10_000,
      text: '# Scrub report — tank\n\nScrub still running; nothing to report yet.\n'
    }
  ]

  versions.set(
    report.id,
    drafts.map(draft => {
      const bytes = bytesFromText(draft.text)

      store.set(versionKey(report.id, draft.version), bytes)

      return { ...report, size: bytes.length, version: draft.version, createdAt: draft.createdAt, updatedAt: draft.createdAt, share: null, archivedAt: draft.archivedAt }
    })
  )

  return versions
}
