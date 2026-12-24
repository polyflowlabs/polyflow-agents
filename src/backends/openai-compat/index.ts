/**
 * The second agent kind: anything speaking OpenAI-compatible streaming (§4).
 *
 * Deliberately unimplemented in this pass. The seam it has to fit through is
 * proven by `MockBackend`, and open question §12.3 — whether this is a v1
 * deliverable at all — is still open. What is settled is its shape: capability
 * flags that are almost all false, so every screen already omits what it
 * cannot report rather than rendering blank tiles (§4.1).
 */

import {
  type AgentBackend,
  type Capabilities,
  type ConnectionState,
  createObservable,
  type EventRecord,
  type Observable,
  type PromptResult,
  type SessionUpdate,
  type Unsubscribe
} from '@/domain'

export const OPENAI_COMPAT_CAPABILITIES: Capabilities = {
  sessions: { search: false, rename: true, pin: true },
  settings: { schemaDriven: false, model: true, providers: false, sessionModel: false },
  extras: { cron: false, skills: false, mcp: false },
  approvals: { requests: false, policy: false },
  logs: { events: true },
  media: { images: true, audioIn: false, audioOut: false },
  // An OpenAI-compatible host serves completions and nothing else — there is no
  // process there to hold a device registry, and no approvals to push about.
  push: { register: false },
  // Nor anywhere to keep a file: completions in, completions out.
  artifacts: { store: false, share: false, apps: false },
  // Nor a list of projects: there is nothing on the other end but a model.
  projects: false,
  // Nor a second agent to hand anything to.
  handoff: false
}

class NotImplemented extends Error {
  constructor(what: string) {
    super(`The OpenAI-compatible backend does not implement ${what} yet.`)
    this.name = 'NotImplemented'
  }
}

export interface OpenAiCompatConfig {
  host: string
  token: string
  /** The identity the user picked, when the host could name one (§4.2). */
  model?: string
}

export class OpenAiCompatBackend implements AgentBackend {
  readonly capabilities = OPENAI_COMPAT_CAPABILITIES

  private readonly state = createObservable<ConnectionState>('idle')

  constructor(private readonly config: OpenAiCompatConfig) {}

  get connectionState(): Observable<ConnectionState> {
    return this.state
  }

  async connect(): Promise<void> {
    this.state.set('error')
    throw new NotImplemented('connect')
  }

  disconnect(): void {
    this.state.set('closed')
  }

  async listSessions() {
    return []
  }

  async createSession(): Promise<string> {
    throw new NotImplemented('createSession')
  }

  async loadSession(): Promise<never> {
    throw new NotImplemented('loadSession')
  }

  async deleteSession(): Promise<void> {
    throw new NotImplemented('deleteSession')
  }

  async renameSession(): Promise<void> {
    throw new NotImplemented('renameSession')
  }

  async searchSessions() {
    return []
  }

  async prompt(): Promise<PromptResult> {
    throw new NotImplemented('prompt')
  }

  async cancel(): Promise<void> {
    throw new NotImplemented('cancel')
  }

  async respondToPermission(): Promise<void> {
    throw new NotImplemented('approvals')
  }

  async respondToClarify(): Promise<void> {
    throw new NotImplemented('clarify')
  }

  subscribe(_id: string, _sink: (u: SessionUpdate) => void): Unsubscribe {
    return () => undefined
  }

  subscribeEvents(_sink: (record: EventRecord) => void): Unsubscribe {
    return () => undefined
  }

  // Every one of these is false in `OPENAI_COMPAT_CAPABILITIES`, so the UI omits
  // the screen and never calls them. Throwing is the honest answer if it does:
  // a fabricated empty list would read on screen as "this agent has no skills"
  // rather than "this agent cannot say".

  async listEvents(): Promise<never> {
    throw new NotImplemented('events')
  }

  async registerPushDevice(): Promise<never> {
    throw new NotImplemented('push registration')
  }

  async unregisterPushDevice(): Promise<never> {
    throw new NotImplemented('push registration')
  }

  async listMcpServers(): Promise<never> {
    throw new NotImplemented('MCP servers')
  }

  async listSkills(): Promise<never> {
    throw new NotImplemented('skills')
  }

  async getModel(): Promise<string | null> {
    // It can answer this one: on an OpenAI-compatible host the identity the
    // user picked *is* the model (§4.3), so the config already holds it — even
    // though there is no list to choose another from.
    return this.config.model?.trim() || null
  }

  async listModels(): Promise<never> {
    throw new NotImplemented('model listing')
  }

  async setModel(): Promise<never> {
    throw new NotImplemented('model selection')
  }

  async getApprovalPolicy(): Promise<never> {
    throw new NotImplemented('approval policy')
  }

  async setApprovalPolicy(): Promise<never> {
    throw new NotImplemented('approval policy')
  }

  async listConfigFields(): Promise<never> {
    throw new NotImplemented('a config schema')
  }

  async setConfigValue(): Promise<never> {
    throw new NotImplemented('config writes')
  }

  async listScheduledJobs(): Promise<never> {
    throw new NotImplemented('scheduled jobs')
  }

  async listScheduledJobRuns(): Promise<never> {
    throw new NotImplemented('scheduled jobs')
  }

  async createScheduledJob(): Promise<never> {
    throw new NotImplemented('scheduled jobs')
  }

  async updateScheduledJob(): Promise<never> {
    throw new NotImplemented('scheduled jobs')
  }

  async deleteScheduledJob(): Promise<never> {
    throw new NotImplemented('scheduled jobs')
  }

  async setScheduledJobEnabled(): Promise<never> {
    throw new NotImplemented('scheduled jobs')
  }

  async triggerScheduledJob(): Promise<never> {
    throw new NotImplemented('scheduled jobs')
  }

  async listDeliveryTargets(): Promise<never> {
    throw new NotImplemented('scheduled jobs')
  }

  async listArtifacts(): Promise<never> {
    throw new NotImplemented('artifacts')
  }

  async getArtifact(): Promise<never> {
    throw new NotImplemented('artifacts')
  }

  async listArtifactVersions(): Promise<never> {
    throw new NotImplemented('artifacts')
  }

  async readArtifact(): Promise<never> {
    throw new NotImplemented('artifacts')
  }

  async readArtifactThumbnail(): Promise<never> {
    throw new NotImplemented('artifacts')
  }

  async uploadArtifact(): Promise<never> {
    throw new NotImplemented('artifacts')
  }

  async renameArtifact(): Promise<never> {
    throw new NotImplemented('artifacts')
  }

  async deleteArtifact(): Promise<never> {
    throw new NotImplemented('artifacts')
  }

  async shareArtifact(): Promise<never> {
    throw new NotImplemented('artifact sharing')
  }

  async unshareArtifact(): Promise<never> {
    throw new NotImplemented('artifact sharing')
  }

  async getApp(): Promise<never> {
    throw new NotImplemented('apps')
  }

  async readAppFile(): Promise<never> {
    throw new NotImplemented('apps')
  }

  async listAppDataKeys(): Promise<never> {
    throw new NotImplemented('apps')
  }

  async getAppData(): Promise<never> {
    throw new NotImplemented('apps')
  }

  async setAppData(): Promise<never> {
    throw new NotImplemented('apps')
  }

  async deleteAppData(): Promise<never> {
    throw new NotImplemented('apps')
  }

  async listProjects(): Promise<never> {
    throw new NotImplemented('projects')
  }

  async createProject(): Promise<never> {
    throw new NotImplemented('projects')
  }

  async updateProject(): Promise<never> {
    throw new NotImplemented('projects')
  }

  async deleteProject(): Promise<never> {
    throw new NotImplemented('projects')
  }

  async listHandoffs(): Promise<never> {
    throw new NotImplemented('hand-offs')
  }

  async respondToHandoff(): Promise<never> {
    throw new NotImplemented('hand-offs')
  }

  async transcribe(): Promise<never> {
    throw new NotImplemented('transcription')
  }

  async speak(): Promise<never> {
    throw new NotImplemented('speech')
  }

  // An OpenAI-compatible host has no sessions of its own to pin a model to —
  // the identity the user picked *is* the model (§4.3), so switching one is
  // switching agents. `settings.sessionModel` is false, so nothing calls this.
  async setSessionModel(): Promise<never> {
    throw new NotImplemented('per-session model')
  }
}
