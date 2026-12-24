/**
 * Thin REST client for `hermes serve`, typed against the vendored upstream
 * types (`vendor/hermes/types/hermes.ts`).
 *
 * Why not vendor `apps/desktop/src/hermes.ts` wholesale, as §9 first assumed:
 * every call in it routes through `window.hermesDesktop.api` — the Electron IPC
 * bridge — and its connection descriptor comes from `window.hermesDesktop
 * .getConnection()`. It is the desktop app's *bridge*, not an HTTP client, so
 * there is nothing there to reuse on a phone. The types are the reusable half
 * and they carry the real maintenance cost. The desktop client is still
 * vendored, unreferenced, under `vendor/hermes/reference/` so `sync-upstream`
 * can diff endpoint shapes against it.
 */

import type { HermesCronCreate, HermesCronJob, HermesCronRun, HermesCronUpdate } from './scheduled'
import type {
  AudioSpeakResponse,
  AudioTranscriptionResponse,
  ConfigSchemaResponse,
  CronDeliveryTarget,
  HermesConfig,
  HermesConfigRecord,
  LogsResponse,
  McpServerSummary,
  ModelInfoResponse,
  ModelOptionsResponse,
  PaginatedSessions,
  ProfilesResponse,
  SessionInfo,
  SessionMessagesResponse,
  SessionSearchResponse,
  SkillInfo,
  StatusResponse
} from '@hermes/types'

export interface HermesRestConfig {
  /** `host:port`, no scheme. */
  host: string
  /** Bearer token, for a host running a token-only auth provider. */
  token?: string
  /** Username/password credentials, for the built-in `basic` provider. */
  password?: { provider: string; username: string; password: string }
  /** Hermes profile to scope profile-aware endpoints to; null → primary. */
  profile?: string | null
  /** Defaults to https for anything that is not a loopback host. */
  secure?: boolean
  fetchImpl?: typeof fetch
}

export interface AuthProviderInfo {
  name: string
  displayName: string
  supportsPassword: boolean
}

export class HermesRestError extends Error {
  readonly status: number
  readonly body: string

  constructor(status: number, body: string, url: string) {
    super(`Hermes API ${status} on ${url}${body ? `: ${body.slice(0, 200)}` : ''}`)
    this.name = 'HermesRestError'
    this.status = status
    this.body = body
  }
}



/**
 * Find out whether a host speaks TLS, by asking it.
 *
 * There is no rule about the *address* that gets this right. `hermes serve`
 * speaks plain HTTP; a tailnet address (100.64.0.0/10) is neither loopback nor
 * public; and any of them could be behind a TLS terminator. So the add-agent
 * flow probes both schemes against `/api/health` — which is public — and
 * remembers the answer on the agent.
 *
 * HTTPS is tried first: guessing wrong in that direction fails safely, whereas
 * defaulting to plaintext against a TLS host would send a password in the clear
 * before anything noticed.
 */
export async function probeScheme(host: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  for (const secure of [true, false]) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5_000)

    try {
      const response = await fetchImpl(`${secure ? 'https' : 'http'}://${host}/api/health`, {
        signal: controller.signal
      })

      // Any HTTP answer proves the scheme, including a 4xx — the endpoint being
      // reachable is the signal, not what it says.
      if (response.status > 0) return secure
    } catch {
      // Wrong scheme, or nothing there. Try the other one before giving up.
    } finally {
      clearTimeout(timer)
    }
  }

  throw new Error(`Nothing answered on ${host} over https or http.`)
}

const DEFAULT_TIMEOUT_MS = 30_000

/**
 * The `polyflow_agents_push` plugin's device route.
 *
 * Hermes mounts a plugin's router under the `name` in its manifest, so this
 * string is the contract between this repo's two halves — change the name in
 * `host/polyflow_agents_push/dashboard/manifest.json` and this breaks silently,
 * which is exactly the drift that plugin's README warns about.
 */
const PUSH_ROUTE = '/api/plugins/polyflow_agents_push/devices'
const ARTIFACTS_ROUTE = '/api/plugins/polyflow_agents_push/artifacts'
const PROJECTS_ROUTE = '/api/plugins/polyflow_agents_push/projects'
const HANDOFFS_ROUTE = '/api/plugins/polyflow_agents_push/handoffs'
const APPS_ROUTE = '/api/plugins/polyflow_agents_push/apps'

/** How long the bytes of one artifact may take to arrive. Same ceiling as an upload. */
const ARTIFACT_BYTES_TIMEOUT_MS = 120_000

/**
 * One artifact as the plugin's routes describe it (`docs/artifacts.md` §4).
 *
 * Already camel-cased on the wire — the route is this repo's own — so the
 * backend's mapping is a coercion, not a translation.
 */
export interface ArtifactRow {
  id: string
  name: string
  /** Absent from a host that predates titles; the backend falls back to the name. */
  title?: string
  titleCustom?: boolean
  kind: string
  mimeType: string
  size: number
  sessionId: string | null
  origin: string
  tool: string | null
  sourcePath: string | null
  createdAt: number
  updatedAt: number
  version: number
  share: { url: string; expiresAt: number | null; createdAt: number | null } | null
}

export interface ArtifactsPage {
  artifacts: ArtifactRow[]
  total: number
}

/** A kept earlier version, described as the artifact at that version (`docs/artifacts.md` §4.2). */
export interface ArtifactVersionRow extends ArtifactRow {
  archivedAt: number
}

/** Audio endpoints scale with payload size, between three and ten minutes. */
function audioTimeoutMs(estimate: number): number {
  return Math.min(600_000, Math.max(180_000, Math.ceil(estimate)))
}

export class HermesRest {
  private readonly config: HermesRestConfig
  private readonly fetchImpl: typeof fetch

  constructor(config: HermesRestConfig) {
    this.config = config
    this.fetchImpl = config.fetchImpl ?? fetch
  }

  get baseUrl(): string {
    // Unknown means unknown, and the fallback has to pick *something* — so it
    // picks what `hermes serve` actually speaks: plain HTTP (§2.5). Inferring
    // TLS from "not loopback" was wrong for the case this app exists for, a
    // tailnet address, and failed invisibly: the TLS handshake lands on a
    // plaintext port, the server logs an invalid request, and the client only
    // ever sees a socket that will not open. `connection.ts` probes and
    // persists the real answer, so this is the pre-probe default, not policy.
    const scheme = (this.config.secure ?? false) ? 'https' : 'http'

    return `${scheme}://${this.config.host}`
  }

  /** WS origin for the same host, used when minting the gateway URL (§5.3). */
  get wsBaseUrl(): string {
    return this.baseUrl.replace(/^http/, 'ws')
  }

  async request<T>(
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<T> {
    const url = `${this.baseUrl}${this.withProfile(path)}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? DEFAULT_TIMEOUT_MS)

    if (init.signal) {
      if (init.signal.aborted) controller.abort()
      else init.signal.addEventListener('abort', () => controller.abort(), { once: true })
    }

    try {
      const response = await this.fetchImpl(url, {
        method: init.method ?? 'GET',
        headers: {
          Accept: 'application/json',
          // Only sent when a bearer token exists. Password auth mints a session
          // cookie instead, which React Native's fetch carries automatically
          // from the platform cookie store.
          ...(this.config.token ? { Authorization: `Bearer ${this.config.token}` } : {}),
          ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' })
        },
        credentials: 'include',
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: controller.signal
      })

      const text = await response.text()

      if (!response.ok) {
        throw new HermesRestError(response.status, text, url)
      }

      return (text ? JSON.parse(text) : undefined) as T
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * A raw body, for the routes that serve bytes rather than JSON.
   *
   * Same credential handling as `request` — bearer header or platform cookie
   * — which is the whole reason artifact bytes come through here and not
   * through an `<Image>` pointed at the URL: on Android the image pipeline
   * carries neither.
   */
  async requestBytes(path: string, timeoutMs = ARTIFACT_BYTES_TIMEOUT_MS): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const url = `${this.baseUrl}${this.withProfile(path)}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: this.config.token ? { Authorization: `Bearer ${this.config.token}` } : {},
        credentials: 'include',
        signal: controller.signal
      })

      if (!response.ok) {
        throw new HermesRestError(response.status, await response.text().catch(() => ''), url)
      }

      const buffer = await response.arrayBuffer()
      const mimeType = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim()

      return { bytes: new Uint8Array(buffer), mimeType }
    } finally {
      clearTimeout(timer)
    }
  }

  /** Profile-scoped endpoints take the profile as a query param, as upstream does. */
  private withProfile(path: string): string {
    const profile = this.config.profile

    if (!profile) return path

    return `${path}${path.includes('?') ? '&' : '?'}profile=${encodeURIComponent(profile)}`
  }

  // --- Sessions -----------------------------------------------------------

  /**
   * The server caps `limit` at 100 and rejects anything larger with a 422, so
   * the clamp is here rather than at each call site — a caller asking for more
   * should get the most it can have, not an error.
   *
   * `order=recent` sorts by latest activity across a compression chain, which
   * is what a "most recent first" list means; the server's own default
   * (`created`) would drop a long-running conversation off the first page the
   * moment it auto-compresses into a fresh id.
   */
  listSessions(limit = 50, offset = 0, minMessages = 1): Promise<PaginatedSessions> {
    const capped = Math.min(Math.max(0, limit), 100)

    return this.request<PaginatedSessions>(
      `/api/sessions?limit=${capped}&offset=${offset}&min_messages=${Math.max(0, minMessages)}&order=recent`,
      { timeoutMs: 60_000 }
    )
  }

  /** One session's row, without dragging a page of them across the network. */
  session(id: string): Promise<SessionInfo> {
    return this.request<SessionInfo>(`/api/sessions/${encodeURIComponent(id)}`)
  }

  sessionMessages(id: string, limit?: number): Promise<SessionMessagesResponse> {
    const suffix = limit ? `?limit=${limit}&order=oldest` : ''

    return this.request<SessionMessagesResponse>(`/api/sessions/${encodeURIComponent(id)}/messages${suffix}`)
  }

  searchSessions(query: string): Promise<SessionSearchResponse> {
    return this.request<SessionSearchResponse>(`/api/sessions/search?q=${encodeURIComponent(query)}`)
  }

  deleteSession(id: string): Promise<void> {
    return this.request<void>(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
  }

  updateSession(id: string, updates: Record<string, unknown>): Promise<void> {
    return this.request<void>(`/api/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: updates })
  }

  // --- Status, config, model ---------------------------------------------

  status(): Promise<StatusResponse> {
    return this.request<StatusResponse>('/api/status', { timeoutMs: 10_000 })
  }

  hermesConfig(): Promise<HermesConfig> {
    return this.request<HermesConfig>('/api/config')
  }

  configSchema(): Promise<ConfigSchemaResponse> {
    return this.request<ConfigSchemaResponse>('/api/config/schema')
  }

  /** The flat key → value record the schema describes. */
  configRecord(): Promise<HermesConfigRecord> {
    return this.request<HermesConfigRecord>('/api/config')
  }

  modelInfo(): Promise<ModelInfoResponse> {
    return this.request<ModelInfoResponse>('/api/model/info')
  }

  modelOptions(): Promise<ModelOptionsResponse> {
    return this.request<ModelOptionsResponse>('/api/model/options')
  }

  // --- Extras -------------------------------------------------------------

  skills(): Promise<SkillInfo[]> {
    return this.request<SkillInfo[]>('/api/skills')
  }

  mcpServers(): Promise<{ servers: McpServerSummary[] }> {
    return this.request<{ servers: McpServerSummary[] }>('/api/mcp/servers')
  }

  /**
   * The agent's jobs — and only the agent's. Unlike every other profile-aware
   * route, this one lists *every* profile's store when no profile is named,
   * so the primary agent's list carried the other profiles' jobs too. The
   * host's own name for the primary profile is `default`.
   */
  cronJobs(): Promise<HermesCronJob[]> {
    const path = this.config.profile ? '/api/cron/jobs' : '/api/cron/jobs?profile=default'

    return this.request<HermesCronJob[]>(path, { timeoutMs: 60_000 })
  }

  /**
   * The sessions a job's runs wrote, newest first. The host caps `limit` at
   * 100 and answers in the sessions list's row shape.
   */
  cronJobRuns(id: string, limit = 20): Promise<{ runs: HermesCronRun[] }> {
    return this.request<{ runs: HermesCronRun[] }>(
      `/api/cron/jobs/${encodeURIComponent(id)}/runs?limit=${Math.max(1, Math.min(100, limit))}`,
      { timeoutMs: 30_000 }
    )
  }

  cronCreate(body: HermesCronCreate): Promise<HermesCronJob> {
    return this.request<HermesCronJob>('/api/cron/jobs', { method: 'POST', body, timeoutMs: 30_000 })
  }

  cronUpdate(id: string, body: HermesCronUpdate): Promise<HermesCronJob> {
    return this.request<HermesCronJob>(`/api/cron/jobs/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body,
      timeoutMs: 30_000
    })
  }

  cronDelete(id: string): Promise<void> {
    return this.request<void>(`/api/cron/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' })
  }

  /** Always includes `local`; the rest are the configured messaging platforms. */
  cronDeliveryTargets(): Promise<{ targets: CronDeliveryTarget[] }> {
    return this.request<{ targets: CronDeliveryTarget[] }>('/api/cron/delivery-targets')
  }

  cronPause(id: string): Promise<void> {
    return this.request<void>(`/api/cron/jobs/${encodeURIComponent(id)}/pause`, { method: 'POST' })
  }

  cronResume(id: string): Promise<void> {
    return this.request<void>(`/api/cron/jobs/${encodeURIComponent(id)}/resume`, { method: 'POST' })
  }

  /**
   * The trigger endpoint deliberately waits for the whole job so its response
   * reflects the persisted result, and an agent job can run for a long time.
   * Upstream allows it a full day; a phone should not hold a request open that
   * long, so this caps at five minutes and lets the event stream report the rest.
   */
  cronTrigger(id: string): Promise<void> {
    return this.request<void>(`/api/cron/jobs/${encodeURIComponent(id)}/trigger`, {
      method: 'POST',
      timeoutMs: 300_000
    })
  }

  // --- Push registration --------------------------------------------------
  //
  // These are the `polyflow_agents_push` plugin's own routes, mounted by
  // `hermes_cli/web_server.py` under `/api/plugins/<name>/` — the same process
  // and port as `/api/ws`, behind the same auth. That is why registration needs
  // no endpoint, no secret and no code of its own beyond this: it is an
  // ordinary authenticated request like every other method on this client.
  //
  // A host without the plugin answers 404, which is how the caller tells "not
  // installed" from "installed and broken".
  //
  // `withProfile` appends `?profile=` here as it does everywhere. Harmless — the
  // route declares no such parameter and FastAPI drops it — but worth knowing it
  // means nothing: the device registry is per host, not per profile.

  registerPush(body: Record<string, unknown>): Promise<void> {
    return this.request<void>(PUSH_ROUTE, { method: 'POST', body, timeoutMs: 15_000 })
  }

  unregisterPush(token: string): Promise<void> {
    return this.request<void>(PUSH_ROUTE, { method: 'DELETE', body: { token }, timeoutMs: 15_000 })
  }

  // --- Artifacts ----------------------------------------------------------
  //
  // The same plugin's artifact routes (`docs/artifacts.md` §4). A host without
  // the plugin answers 404 to the list, which is how the screen tells "not set
  // up" from "broken", exactly as registration does.

  listArtifacts(query: { session?: string; project?: string; kind?: string; limit?: number; offset?: number } = {}): Promise<ArtifactsPage> {
    const params = new URLSearchParams()

    if (query.session) params.set('session', query.session)
    if (query.project) params.set('project', query.project)
    if (query.kind) params.set('kind', query.kind)
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    if (query.offset) params.set('offset', String(query.offset))

    const suffix = params.toString()

    return this.request<ArtifactsPage>(`${ARTIFACTS_ROUTE}${suffix ? `?${suffix}` : ''}`, { timeoutMs: 15_000 })
  }

  artifact(id: string): Promise<ArtifactRow> {
    return this.request<ArtifactRow>(`${ARTIFACTS_ROUTE}/${encodeURIComponent(id)}`, { timeoutMs: 15_000 })
  }

  /** The kept earlier versions, newest first. */
  artifactVersions(id: string): Promise<{ versions: ArtifactVersionRow[]; total: number }> {
    return this.request<{ versions: ArtifactVersionRow[]; total: number }>(`${ARTIFACTS_ROUTE}/${encodeURIComponent(id)}/versions`, { timeoutMs: 15_000 })
  }

  /**
   * The bytes, at a URL that names the version.
   *
   * The host serves both bytes routes with `Cache-Control: max-age=86400`
   * on the promise that the bytes for one id and version never change. The
   * HTTP cache under `fetch` (OkHttp on Android, NSURLCache on iOS) keys on
   * the whole URL, so `v=` is what turns a rewrite into a fresh download
   * rather than a day of the old file — and, on the host, what names a kept
   * earlier version rather than the current bytes.
   */
  artifactBytes(id: string, version: number): Promise<{ bytes: Uint8Array; mimeType: string }> {
    return this.requestBytes(`${ARTIFACTS_ROUTE}/${encodeURIComponent(id)}/content?v=${encodeURIComponent(version)}`)
  }

  /** Rendered on first request; a cold LibreOffice can take most of a minute. */
  artifactThumbnail(id: string, version: number): Promise<{ bytes: Uint8Array; mimeType: string }> {
    return this.requestBytes(`${ARTIFACTS_ROUTE}/${encodeURIComponent(id)}/thumbnail?v=${encodeURIComponent(version)}`, 90_000)
  }

  uploadArtifact(body: { name: string; title?: string; mimeType: string; sessionId: string; dataUrl: string }): Promise<{ ok: boolean; artifact: ArtifactRow }> {
    return this.request<{ ok: boolean; artifact: ArtifactRow }>(ARTIFACTS_ROUTE, {
      method: 'POST',
      body,
      timeoutMs: ARTIFACT_BYTES_TIMEOUT_MS
    })
  }

  /** `{title}`; null hands naming back to the file (`docs/artifacts.md` §4.3). */
  retitleArtifact(id: string, title: string | null): Promise<{ ok: boolean; artifact: ArtifactRow }> {
    return this.request<{ ok: boolean; artifact: ArtifactRow }>(`${ARTIFACTS_ROUTE}/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { title },
      timeoutMs: 15_000
    })
  }

  deleteArtifact(id: string): Promise<void> {
    return this.request<void>(`${ARTIFACTS_ROUTE}/${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 15_000 })
  }

  shareArtifact(id: string, body: { expiresInHours?: number }): Promise<{ ok: boolean; artifact: ArtifactRow }> {
    return this.request<{ ok: boolean; artifact: ArtifactRow }>(`${ARTIFACTS_ROUTE}/${encodeURIComponent(id)}/share`, {
      method: 'POST',
      body,
      timeoutMs: 15_000
    })
  }

  unshareArtifact(id: string): Promise<void> {
    return this.request<void>(`${ARTIFACTS_ROUTE}/${encodeURIComponent(id)}/share`, { method: 'DELETE', timeoutMs: 15_000 })
  }

  // --- Projects -----------------------------------------------------------
  //
  // The same plugin again (`host/polyflow_agents_push/projects.py`). A list
  // belongs to a profile, and `withProfile` already names it on every request
  // — left out for the default profile, which is how the plugin reads it too.
  // Returned unparsed: `projects.ts` is what decides whether a row is one.

  listProjects(): Promise<unknown> {
    return this.request<unknown>(PROJECTS_ROUTE, { timeoutMs: 15_000 })
  }

  createProject(name: string): Promise<unknown> {
    return this.request<unknown>(PROJECTS_ROUTE, { method: 'POST', body: { name }, timeoutMs: 15_000 })
  }

  updateProject(id: string, patch: { name?: string; sessionId?: string | null; handoff?: string }): Promise<unknown> {
    return this.request<unknown>(`${PROJECTS_ROUTE}/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: patch,
      timeoutMs: 15_000
    })
  }

  deleteProject(id: string): Promise<void> {
    return this.request<void>(`${PROJECTS_ROUTE}/${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 15_000 })
  }

  // --- Hand-offs ----------------------------------------------------------
  //
  // The same plugin (`host/polyflow_agents_push/handoff.py`): what the
  // private agent wants to send to the cloud agent and is waiting to be told
  // it may. `withProfile` names the profile as everywhere; only the default
  // one ever has any. Returned unparsed: `handoff.ts` decides what is one.

  listHandoffs(sessionId: string): Promise<unknown> {
    return this.request<unknown>(`${HANDOFFS_ROUTE}?session=${encodeURIComponent(sessionId)}`, { timeoutMs: 10_000 })
  }

  answerHandoff(id: string, decision: 'allow' | 'deny', sha256: string): Promise<unknown> {
    return this.request<unknown>(`${HANDOFFS_ROUTE}/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: { decision, sha256 },
      timeoutMs: 15_000
    })
  }

  // --- Apps ---------------------------------------------------------------
  //
  // The plugin's app routes (`host/polyflow_agents_push/apps.py`,
  // `docs/artifacts.md` §8). An app belongs to a profile, which `withProfile`
  // names as it does everywhere; under another profile the host answers 404.
  // The manifest is returned unparsed: `domain/apps.ts` decides whether it
  // is one.

  /**
   * One piece of an app route. `.` and `..` survive escaping and are folded
   * away when the URL is read, so a piece that is one of them would name a
   * different route than the one written here; they are refused instead.
   */
  private appSegment(value: string): string {
    if (value === '' || value === '.' || value === '..') throw new Error('That is not a name the host will take.')

    return encodeURIComponent(value)
  }

  app(id: string): Promise<unknown> {
    return this.request<unknown>(`${APPS_ROUTE}/${this.appSegment(id)}`, { timeoutMs: 15_000 })
  }

  /** `?v=` for the same reason artifact bytes carry it: one URL, one set of bytes, for the HTTP cache under `fetch`. */
  appFile(id: string, version: number, path: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const encoded = path
      .split('/')
      .map(piece => this.appSegment(piece))
      .join('/')

    return this.requestBytes(`${APPS_ROUTE}/${this.appSegment(id)}/files/${encoded}?v=${encodeURIComponent(version)}`)
  }

  appDataKeys(id: string): Promise<{ keys: string[] }> {
    return this.request<{ keys: string[] }>(`${APPS_ROUTE}/${this.appSegment(id)}/data`, { timeoutMs: 15_000 })
  }

  appData(id: string, key: string): Promise<{ value: unknown }> {
    return this.request<{ value: unknown }>(`${APPS_ROUTE}/${this.appSegment(id)}/data/${this.appSegment(key)}`, { timeoutMs: 15_000 })
  }

  putAppData(id: string, key: string, value: unknown): Promise<void> {
    return this.request<void>(`${APPS_ROUTE}/${this.appSegment(id)}/data/${this.appSegment(key)}`, {
      method: 'PUT',
      body: { value },
      timeoutMs: 15_000
    })
  }

  deleteAppData(id: string, key: string): Promise<void> {
    return this.request<void>(`${APPS_ROUTE}/${this.appSegment(id)}/data/${this.appSegment(key)}`, { method: 'DELETE', timeoutMs: 15_000 })
  }

  transcribe(dataUrl: string, mimeType: string): Promise<AudioTranscriptionResponse> {
    return this.request<AudioTranscriptionResponse>('/api/audio/transcribe', {
      method: 'POST',
      body: { data_url: dataUrl, mime_type: mimeType },
      // Transcription blocks on provider STT and base64 handling; the clip's
      // own length is the only signal for how long that takes.
      timeoutMs: audioTimeoutMs(dataUrl.length * 0.1)
    })
  }

  speak(text: string): Promise<AudioSpeakResponse> {
    return this.request<AudioSpeakResponse>('/api/audio/speak', {
      method: 'POST',
      body: { text },
      timeoutMs: audioTimeoutMs(text.length * 35)
    })
  }

  logs(limit = 200): Promise<LogsResponse> {
    return this.request<LogsResponse>(`/api/logs?limit=${limit}`)
  }

  /**
   * Single-use WebSocket ticket for any session-gated gateway — OAuth *or*
   * password. TTL is 30 seconds, so this is minted immediately before dialling
   * and never cached (§5.3).
   *
   * The reason it exists is worth remembering: a WebSocket upgrade cannot carry
   * an `Authorization` header, so a session-authenticated client has no way to
   * present its credential except as a query param.
   */
  wsTicket(): Promise<{ ticket: string; ttl_seconds: number }> {
    return this.request<{ ticket: string; ttl_seconds: number }>('/api/auth/ws-ticket', {
      method: 'POST',
      timeoutMs: 10_000
    })
  }

  // --- Auth ---------------------------------------------------------------

  /**
   * Which auth providers the host offers. Public — no credential needed — so
   * this is how the app discovers what to ask the user for before it has one.
   */
  /**
   * The identities this host carries (§4.2).
   *
   * Public shape, but not a public endpoint — it needs the credential, which is
   * why discovery runs after authentication rather than alongside the
   * reachability probe.
   */
  profiles(): Promise<ProfilesResponse> {
    return this.request<ProfilesResponse>('/api/profiles')
  }

  async authProviders(): Promise<AuthProviderInfo[]> {
    const result = await this.request<{ providers?: Array<{ name: string; display_name: string; supports_password?: boolean }> }>(
      '/api/auth/providers',
      { timeoutMs: 10_000 }
    )

    return (result.providers ?? []).map(provider => ({
      name: provider.name,
      displayName: provider.display_name,
      supportsPassword: provider.supports_password === true
    }))
  }

  /**
   * Exchange username/password for a session.
   *
   * The server sets its session cookies on this response and returns only
   * `{ok, next}` — the access token is never in the body. That is why the rest
   * of this client sends `credentials: 'include'` rather than holding a token:
   * the credential lives in the platform cookie store, not in app memory.
   */
  async login(): Promise<void> {
    const credentials = this.config.password

    if (!credentials) throw new Error('No password credentials configured for this agent.')

    await this.request<{ ok: boolean; next?: string }>('/auth/password-login', {
      method: 'POST',
      body: {
        provider: credentials.provider,
        username: credentials.username,
        password: credentials.password
      },
      timeoutMs: 20_000
    })
  }
}
