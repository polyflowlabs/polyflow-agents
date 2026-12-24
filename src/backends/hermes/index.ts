/**
 * The Hermes backend: REST for state, the JSON-RPC gateway for the live turn.
 *
 * The gateway client itself is upstream code, vendored unmodified
 * (`vendor/hermes/shared/json-rpc-gateway.ts`) — it already ships backoff-free
 * connect with a 15s timeout chosen so a sleep/wake reconnect cannot hang the
 * composer (§5.4), and `resolveGatewayWsUrl` already implements the
 * mint-then-dial contract the 30-second ticket TTL demands (§5.3).
 */

import { File } from 'expo-file-system'

import {
  buildHermesWebSocketUrl,
  type ConnectionState as GatewayConnectionState,
  type GatewayEvent,
  JsonRpcGatewayClient,
  JsonRpcGatewayError,
  resolveGatewayWsUrl
} from '@hermes/shared'

import {
  type AgentBackend,
  type AppManifest,
  type ApprovalPolicy,
  type Artifact,
  type ArtifactBytes,
  type ArtifactKind,
  type ArtifactOrigin,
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
  type DeliveryTarget,
  type ScheduledJob,
  type ScheduledJobDraft,
  type ScheduledJobRun,
  type ScheduledJobUpdate,
  type EventRecord,
  type McpServerStatus,
  type ModelOption,
  type ModelSwitch,
  type NewSessionOptions,
  NO_IMAGES,
  type PromptResult,
  type PromptStatus,
  type PushDeviceRegistration,
  type StoredImage,
  type ClarifyRequest,
  type PermissionRequest,
  type Observable,
  type PermissionOutcome,
  type HandoffDecision,
  type HandoffRequest,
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
  parseAppManifest
} from '@/domain'

import { mapGatewayEvent, type MapContext, toEventRecord } from './event-map'
import { createHeldEvents } from './held-events'
import { toCreatePayload, toDeliveryTarget, toScheduledJob, toScheduledJobRun, toUpdatePayload } from './scheduled'
import { toHandoffRequests } from './handoff'
import { toProjectResult, toProjects } from './projects'
import { toSearchHit, toSessionSummary, toTranscriptEntries, usableTitle } from './normalize'
import { type ArtifactRow, type ArtifactVersionRow, HermesRest, type HermesRestConfig, HermesRestError } from './rest'

export { HermesRest, HermesRestError, probeScheme } from './rest'
export { mapGatewayEvent } from './event-map'

/**
 * What `session.resume` answers with.
 *
 * Only the fields this client acts on. `pending_approval` is the one that
 * matters here: upstream returns it "so a reconnect can restore a prompt whose
 * original event was emitted while the client transport was detached".
 */
interface ResumeResult {
  session_id?: string
  pending_approval?: {
    request_id?: string
    command?: string
    description?: string
    allow_permanent?: boolean
  }
  pending_clarify?: {
    request_id?: string
    question?: string
    choices?: unknown[] | null
    multi_select?: boolean
  }
}

/**
 * `prompt.submit` is fire-and-forget — turn completion arrives as events, not
 * as the RPC return — so its ack timeout matches the backend's own agent-turn
 * ceiling rather than the generic default (upstream `hermes.ts`).
 */
const PROMPT_SUBMIT_TIMEOUT_MS = 1_800_000

/**
 * How long an image upload may take.
 *
 * Generous against the gateway's own 25 MB ceiling on a phone radio, and well
 * short of the submit timeout: an attach that has not landed is a turn that
 * must not be sent, so this failing is the useful outcome, not a lost image.
 */
const IMAGE_ATTACH_TIMEOUT_MS = 120_000

/**
 * What an uncaptioned image asks.
 *
 * Matches the host's own wording for the same situation
 * (`_build_image_ref_message`), so a turn reads identically whichever client
 * sent it.
 */
const IMPLIED_IMAGE_PROMPT = 'What do you see in this image?'

/**
 * How long the socket may sit silent before its liveness is checked.
 *
 * A phone loses a WebSocket without being told: a carrier NAT reaps an idle
 * mapping, a wifi hop changes the path, the OS freezes the radio in background.
 * None of those produce a close frame, so the client goes on believing it is
 * connected while nothing can reach it — the chat that quietly stops updating
 * and never comes back, because the redial only ever fires on a socket that
 * announced its own death.
 *
 * Counted from the last frame *received*, so a busy session is never probed.
 */
const IDLE_PROBE_AFTER_MS = 45_000

/** How often idleness is reassessed. Well under the window it guards. */
const LIVENESS_TICK_MS = 15_000

/**
 * How long the liveness probe waits for an answer.
 *
 * Short on purpose: this is asked of a socket that has already been silent for
 * a while, and the useful outcome is finding out quickly that it is dead. A
 * live-but-slow host costs one redial, which reconnects.
 */
const LIVENESS_PROBE_TIMEOUT_MS = 10_000

/**
 * How long the *foreground* liveness probe waits.
 *
 * This was 4 seconds, on the reasoning that someone has just opened the app
 * and is waiting. It was wrong more often than it was fast. The phone reaches
 * the host over Tailscale, whose tunnel re-handshakes after a sleep, and the
 * host reads each socket's requests in series behind whatever handler is
 * already running — so the first round trip after waking routinely took
 * longer than four seconds on a connection that was perfectly alive. And the
 * cost of being wrong is not "one redial": it is a full teardown — in-flight
 * tools marked unknown, a stream-cut row, a prompt still waiting on its
 * acknowledgement rejected, the transcript refetched — which is the pause on
 * coming back into the app that this probe was meant to remove.
 *
 * Same window as the watchdog now. A socket that is genuinely dead still
 * surfaces in ten seconds rather than the watchdog's minute-plus.
 */
const LIVENESS_FOREGROUND_TIMEOUT_MS = LIVENESS_PROBE_TIMEOUT_MS

/**
 * How long a password login is assumed good for.
 *
 * Deliberately short of any real session lifetime: the cost of being wrong is
 * one 401 that the next dial re-authenticates through, and the cost of being
 * too eager is a rate-limit lockout.
 */
const LOGIN_REUSE_MS = 300_000

/** Hermes reports nearly everything (§4.1). */
export const HERMES_CAPABILITIES: Capabilities = {
  sessions: { search: true, rename: true, pin: true },
  settings: { schemaDriven: true, model: true, providers: true, sessionModel: true },
  extras: { cron: true, skills: true, mcp: true },
  approvals: { requests: true, policy: true },
  logs: { events: true },
  // Audio is request/response REST, not a duplex channel — push-to-talk only (§2.6, §7.9).
  media: { images: true, audioIn: true, audioOut: true },
  // True of the *kind*, not of a given host: the route exists once the
  // `polyflow_agents_push` plugin is installed and enabled. Without it, 404.
  push: { register: true },
  // Same plugin, same caveat. `share` is "links can be minted"; whether one
  // clears the host's auth gate is the host's call (`docs/artifacts.md` §5).
  // `apps` is a newer part of the plugin again: a host from before it never
  // lists an artifact of kind `app`, so nothing ever asks it for one.
  artifacts: { store: true, share: true, apps: true },
  // The plugin once more, and a newer part of it: a host whose plugin predates
  // projects answers 404 exactly as one without the plugin does.
  projects: true,
  // And once more. A host whose plugin predates hand-offs sends projects with
  // no hand-off setting and answers 404 to the list of waiting ones; so does
  // an agent with no cloud agent beside it, less the 404.
  handoff: true
}

const OUTCOME_TO_CHOICE: Record<PermissionOutcome, string> = {
  // Canonical gateway choices are `once | session | always | deny`.
  allow_once: 'once',
  allow_always: 'always',
  deny: 'deny'
}

export interface HermesBackendConfig extends HermesRestConfig {
  authMode: 'token' | 'oauth' | 'password'
}

export class HermesBackend implements AgentBackend {
  readonly capabilities = HERMES_CAPABILITIES

  private readonly config: HermesBackendConfig
  private readonly rest: HermesRest
  private readonly gateway: JsonRpcGatewayClient
  private readonly state = createObservable<ConnectionState>('idle')
  private readonly sinks = new Map<SessionId, Set<(u: SessionUpdate) => void>>()
  private readonly eventSinks = new Set<(record: EventRecord) => void>()
  /**
   * Stored session id → live runtime id, and back.
   *
   * These are two different identifiers for the same conversation and Hermes
   * does not accept one where it wants the other. `/api/sessions` lists
   * *stored* ids (`20260818_195944_3b37eb`); every gateway RPC and every event
   * uses the *runtime* id (`93ed1b33`), which only exists once a session has
   * been resumed and changes each time it is. Prompting with a stored id
   * returns `4001 session not found`, and — worse, because it is silent —
   * subscribing with one matches no events at all, so a turn would stream to
   * nobody.
   */
  private readonly runtimeByStored = new Map<SessionId, string>()
  private readonly storedByRuntime = new Map<string, SessionId>()
  private readonly resuming = new Map<SessionId, Promise<string>>()
  /**
   * Events that arrived naming a runtime id this client cannot translate yet.
   *
   * See `dispatch`, and `held-events.ts` for what it keeps and for how long.
   */
  private readonly held = createHeldEvents<GatewayEvent>()
  /**
   * Approvals recovered from a resume snapshot, by session.
   *
   * Resume is the only place an approval raised while this client was away can
   * still be found; the event that announced it is long gone. Read by
   * `loadSession`, and handed to the open chat directly by `deliver` — see
   * there for why the load alone missed it.
   */
  private readonly pendingApprovals = new Map<SessionId, PermissionRequest>()
  /** Questions recovered from a resume snapshot, for the same reason. */
  private readonly pendingClarifies = new Map<SessionId, ClarifyRequest>()
  private readonly mapContext: MapContext = { now: 0, toolStartedAt: new Map(), approvalTimeoutMs: null }
  private detachGateway: Unsubscribe | null = null
  /**
   * When this client last exchanged a password for a session cookie.
   *
   * The cookie outlives a single dial, and the host rate-limits logins — so
   * re-authenticating on every reconnect is both wasted and the thing that
   * earns a 429. A redial inside the window reuses the session it already has.
   */
  private lastLoginAt = 0

  /** When a frame last arrived from the host. The liveness watchdog reads it. */
  private lastFrameAt = 0
  private livenessTimer: ReturnType<typeof setInterval> | null = null
  /** True while a probe is outstanding, so ticks do not pile them up. */
  private probing = false

  constructor(config: HermesBackendConfig) {
    this.config = config
    this.rest = new HermesRest(config)
    this.gateway = new JsonRpcGatewayClient({
      closedErrorMessage: 'Hermes gateway connection closed',
      connectErrorMessage: 'Could not reach the Hermes gateway',
      notConnectedErrorMessage: 'Hermes gateway is not connected',
      requestIdPrefix: 'hh'
    })
  }

  get connectionState(): Observable<ConnectionState> {
    return this.state
  }

  /** Exposed for screens that read Hermes-only surfaces (settings, activity). */
  get api(): HermesRest {
    return this.rest
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return

    this.state.set('connecting')

    // Password auth has to establish the session before anything else: the
    // ticket endpoint is itself session-gated, so minting one without logging
    // in first returns 401, not a ticket.
    if (this.config.authMode === 'password' && Date.now() - this.lastLoginAt > LOGIN_REUSE_MS) {
      await this.rest.login()
      this.lastLoginAt = Date.now()
    }

    if (signal?.aborted) return

    const wsUrl = await this.resolveWsUrl()

    if (signal?.aborted) return

    this.detachGateway?.()
    const offState = this.gateway.onState((next: GatewayConnectionState) => this.state.set(next))
    const offEvents = this.gateway.onAny(event => this.dispatch(event))

    this.detachGateway = () => {
      offState()
      offEvents()
    }

    await this.gateway.connect(wsUrl)

    this.lastFrameAt = Date.now()
    this.startLivenessWatch()
    this.resumeWatchedSessions()

    // Not awaited: a slow or unavailable config read must not hold up the
    // socket. The countdown is absent until it lands, never wrong.
    void this.loadApprovalTimeout()
  }

  disconnect(): void {
    this.stopLivenessWatch()
    this.detachGateway?.()
    this.detachGateway = null
    this.gateway.close()
    this.state.set('closed')

    // Runtime ids belong to the connection that minted them. Keeping them
    // across a reconnect would send prompts to sessions that no longer exist.
    this.runtimeByStored.clear()
    this.storedByRuntime.clear()
    this.resuming.clear()
    // Anything still waiting was waiting on a resume over the socket that has
    // just gone. The reconnect refetches the transcript, which is what closes
    // that gap now (§5.4).
    this.held.clear()
  }

  /**
   * The runtime id for a stored session, resuming it if necessary.
   *
   * Resume is idempotent and cheap on an already-live session, so this is safe
   * to call before every prompt. In-flight resumes are shared rather than
   * duplicated: opening a chat fires the transcript load and the subscription
   * at once, and two resumes for one session would mint two runtimes.
   */
  private async runtimeIdFor(stored: SessionId): Promise<string> {
    const known = this.runtimeByStored.get(stored)

    if (known) return known

    const inFlight = this.resuming.get(stored)

    if (inFlight) return inFlight

    const pending = this.gateway
      .request<ResumeResult>('session.resume', {
        session_id: stored,
        ...(this.config.profile ? { profile: this.config.profile } : {})
      })
      .then(result => {
        const runtime = result?.session_id || stored
        this.rememberRuntime(stored, runtime)

        const waiting = result?.pending_approval

        if (waiting?.request_id) {
          const command = String(waiting.command ?? '')
          const req: PermissionRequest = {
            id: String(waiting.request_id),
            sessionId: stored,
            tool: 'shell',
            command,
            description: String(waiting.description ?? '') || 'A command is waiting on your answer.',
            sudo: /^\s*sudo\b/.test(command),
            allowPermanent: waiting.allow_permanent !== false,
            // Deliberately no deadline. The host's timeout runs from when the
            // prompt was raised, which may have been long before this resume —
            // a countdown anchored to now would promise time that is gone.
            expiresAt: null
          }

          this.pendingApprovals.set(stored, req)
          this.deliver(stored, { kind: 'permission_request', req })
        } else {
          this.pendingApprovals.delete(stored)
        }

        const asking = result?.pending_clarify

        if (asking?.request_id) {
          const req: ClarifyRequest = {
            id: String(asking.request_id),
            sessionId: stored,
            question: String(asking.question ?? '') || 'The agent asked a question.',
            choices: Array.isArray(asking.choices) ? asking.choices.map(choice => String(choice)) : [],
            multiSelect: asking.multi_select === true
          }

          this.pendingClarifies.set(stored, req)
          this.deliver(stored, { kind: 'clarify_request', req })
        } else {
          this.pendingClarifies.delete(stored)
        }

        return runtime
      })
      .finally(() => {
        this.resuming.delete(stored)
      })

    this.resuming.set(stored, pending)

    return pending
  }

  /**
   * Give every session still on screen a runtime id for *this* connection.
   *
   * Runtime ids belong to the socket that minted them and `disconnect` drops
   * them, so a reconnect leaves each open chat subscribed under a stored id
   * the host will never name. This is what rebuilds the mapping, and it runs
   * on the way up rather than on subscribe because the subscription is
   * normally already in place by then — the screen outlives the socket.
   *
   * Unawaited and individually caught: a session that will not resume must not
   * hold up the connection or take its neighbours down with it.
   */
  private resumeWatchedSessions(): void {
    for (const id of this.sinks.keys()) void this.runtimeIdFor(id).catch(() => undefined)
  }

  /**
   * Hand what a resume learned straight to whoever has the session open.
   *
   * The snapshot is also kept for `loadSession`, but that is not enough on its
   * own. The transcript load routinely runs *before* the resume that carries
   * the prompt: on the way back from background it asks a socket the OS has
   * already cut, which still answers with the runtime id it already knew and
   * skips the resume; on a reconnect it asks the backend `useConnection`
   * publishes before dialling, and the resume throws "not connected" and is
   * swallowed. The resume that finally lands is the one `connect` fires for
   * every watched session — and it wrote into a map nothing on screen read
   * until the chat was next mounted. So an approval you were pushed about was
   * invisible until you left the chat and came back.
   *
   * Whichever of the two arrives last now reaches the screen. The sink keeps a
   * request it already shows, so this never clobbers a live one.
   */
  private deliver(stored: SessionId, update: SessionUpdate): void {
    const sinks = this.sinks.get(stored)

    if (!sinks?.size) return

    for (const sink of sinks) sink(update)
  }

  private rememberRuntime(stored: SessionId, runtime: string): void {
    this.runtimeByStored.set(stored, runtime)
    this.storedByRuntime.set(runtime, stored)

    // The mapping is the thing anything held was waiting for.
    this.flushHeld()
  }

  /**
   * Mint the ticket immediately before dialling and never cache it: the TTL is
   * 30 seconds, and a phone waking from an hour in background has a stale
   * everything (§5.3).
   */
  private resolveWsUrl(): Promise<string> {
    const token = this.config.token
    const dial = (authParam?: readonly [string, string]) =>
      buildHermesWebSocketUrl({
        path: '/api/ws',
        host: this.config.host,
        protocol: this.rest.baseUrl.startsWith('https') ? 'https:' : 'http:',
        params: this.config.profile ? { profile: this.config.profile } : {},
        authParam
      })

    const base = dial(this.config.authMode === 'token' && token ? ['token', token] : undefined)

    return resolveGatewayWsUrl(
      {
        // Session auth — OAuth *or* password — cannot put a credential on a
        // WebSocket upgrade, so it dials with a single-use ticket instead.
        // Minted here, immediately before the dial, because the TTL is 30
        // seconds and a phone waking from background has a stale everything.
        getGatewayWsUrl: async () => {
          if (this.config.authMode === 'token') return base

          const { ticket } = await this.rest.wsTicket()

          return dial(['ticket', ticket])
        }
      },
      { authMode: this.config.authMode, profile: this.config.profile ?? null, wsUrl: base }
    )
  }

  /**
   * Read `approvals.timeout` once per connection so an approval can carry a
   * real deadline (§7.6).
   *
   * Best-effort by design: a host that does not report it leaves the countdown
   * absent rather than inventing one from the documented default, since the
   * whole point of the number is that it is the host's, not ours.
   */
  private async loadApprovalTimeout(): Promise<void> {
    try {
      const record = (await this.rest.configRecord()) as Record<string, unknown>
      const nested = (record.approvals as { timeout?: unknown } | undefined)?.timeout
      const seconds = Number(record['approvals.timeout'] ?? nested)

      this.mapContext.approvalTimeoutMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
    } catch {
      this.mapContext.approvalTimeoutMs = null
    }
  }

  // --- Liveness -----------------------------------------------------------

  /**
   * Notice a socket that died without saying so, and report it as closed.
   *
   * The vendored gateway client has no keepalive and this file does not add one
   * to it — upstream stays unmodified. Instead: if nothing has arrived for a
   * while, ask the host something cheap. An answer of *any* kind proves the
   * socket carries traffic, an error reply included — the point is the round
   * trip, not the result. Silence past the probe timeout means the connection
   * is gone, and calling `disconnect()` puts the state machine into `closed`,
   * which is what the redial watcher in `useConnection` is already waiting for.
   */
  private startLivenessWatch(): void {
    this.stopLivenessWatch()

    this.livenessTimer = setInterval(() => {
      void this.probeLiveness()
    }, LIVENESS_TICK_MS)
  }

  private stopLivenessWatch(): void {
    if (this.livenessTimer !== null) clearInterval(this.livenessTimer)

    this.livenessTimer = null
    this.probing = false
  }

  /**
   * Ask the socket whether it is still there, on demand (`AgentBackend`).
   *
   * Same probe the watchdog runs, with two differences that matter only when a
   * person is waiting on the answer: it uses a shorter timeout, and it is
   * allowed to skip the idle window's *tick*, not the window itself. A socket
   * that has carried a frame within `IDLE_PROBE_AFTER_MS` is still taken at its
   * word — a two-second trip out of the app must not cost a round trip — so
   * this is free in the common case and only spends anything when the silence
   * is already long enough to be suspicious.
   */
  checkLiveness(): Promise<void> {
    return this.probeLiveness(LIVENESS_FOREGROUND_TIMEOUT_MS)
  }

  private async probeLiveness(timeoutMs: number = LIVENESS_PROBE_TIMEOUT_MS): Promise<void> {
    if (this.probing || this.state.get() !== 'open') return
    if (Date.now() - this.lastFrameAt < IDLE_PROBE_AFTER_MS) return

    this.probing = true

    try {
      await this.gateway.request('config.get', { key: APPROVAL_MODE_KEY }, timeoutMs)
      this.lastFrameAt = Date.now()
    } catch (cause) {
      // The host answering "no such key", or anything else it has an opinion
      // about, is a healthy socket. Only a timeout or a send that could not
      // leave says the connection is gone.
      if (cause instanceof JsonRpcGatewayError) {
        this.lastFrameAt = Date.now()
      } else if (this.state.get() === 'open') {
        this.disconnect()
      }
    } finally {
      this.probing = false
    }
  }

  private dispatch(event: GatewayEvent): void {
    this.mapContext.now = Date.now()

    // Any frame at all is proof of life, whatever it turns out to say.
    this.lastFrameAt = this.mapContext.now

    // Activity and Logs are agent-scoped: every event reaches them, including
    // ones for a session nobody has open.
    //
    // Named by the *stored* id wherever it is known. Events carry the runtime
    // id, which is minted fresh by every `session.resume` — so a completion
    // announced under it was keyed by something that changes each time a chat
    // is reopened. The notification ledger therefore never recognised the turn
    // it had already announced, and rang again for it; and the id it attached
    // to the banner was one no REST route can look up, so tapping it opened an
    // empty chat. It is also the id the host's own push uses, which is what
    // lets the two paths finally agree on one key for one happening.
    if (this.eventSinks.size) {
      const stored = event.session_id ? this.storedByRuntime.get(event.session_id) : undefined
      const record = toEventRecord(event, this.mapContext.now, stored)

      for (const sink of this.eventSinks) sink(record)
    }

    const runtimeId = event.session_id

    if (!runtimeId) return
    if (this.routeToSession(event, runtimeId)) return

    // Nobody is listening under that id *yet*.
    //
    // A reconnect clears the id maps and re-mints them with a `session.resume`
    // that `subscribe` deliberately does not await. Until it lands, every event
    // for the session names a runtime id this client cannot translate, matches
    // no sink, and used to be dropped on the floor — so a turn that was already
    // running when the socket came back streamed to nobody for the length of a
    // round trip, and the chat sat there looking idle while the agent worked.
    //
    // Held rather than dropped, and only while a resume is actually in flight:
    // outside that window an unknown id really is a session nobody has open,
    // which is what the event sinks above are for.
    if (this.resuming.size > 0) this.held.hold(event, this.mapContext.now)
  }

  /**
   * Deliver one event to the session that is listening for it.
   *
   * Returns whether anyone was. The caller uses that to decide between holding
   * the event for a resume and letting it go.
   */
  private routeToSession(event: GatewayEvent, runtimeId: string): boolean {
    // Events are keyed by runtime id; the UI subscribes by stored id. Fall back
    // to the raw id so a session the app only knows by one name still matches.
    const sessionId = this.storedByRuntime.get(runtimeId) ?? runtimeId
    const sinks = this.sinks.get(sessionId)

    if (!sinks?.size) return false

    for (const update of mapGatewayEvent(event, this.mapContext)) {
      for (const sink of sinks) sink(update)
    }

    return true
  }

  /**
   * Replay whatever was waiting on a session id that has just been learned.
   *
   * Through `routeToSession` alone: the event sinks were served on the way in,
   * and Activity must not show the same row twice.
   */
  private flushHeld(): void {
    this.held.flush(
      (event, at) => {
        if (!event.session_id) return true

        // Map against the clock the event *arrived* on. `mapContext.now` is
        // what a tool's duration and an approval's deadline are measured from,
        // and replaying against the current time would silently charge them
        // for however long the resume took.
        const resumed = this.mapContext.now

        this.mapContext.now = at

        try {
          return this.routeToSession(event, event.session_id)
        } finally {
          this.mapContext.now = resumed
        }
      },
      Date.now(),
      this.resuming.size > 0
    )
  }

  // --- Sessions -----------------------------------------------------------

  async listSessions(query?: SessionQuery): Promise<SessionSummary[]> {
    const page = await this.rest.listSessions(query?.limit ?? 50, query?.offset ?? 0)

    return page.sessions.map(toSessionSummary)
  }

  async createSession(opts: NewSessionOptions): Promise<SessionId> {
    const created = await this.gateway.request<{ session_id: string; stored_session_id?: string }>('session.create', {
      // An empty folder is refused by newer hosts; left out, the host uses its own.
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(this.config.profile ? { profile: this.config.profile } : {})
    })

    const stored = created.stored_session_id ?? created.session_id

    // Create hands back both ids, so this session never needs a resume to be
    // promptable — seed the mapping while we have it.
    this.rememberRuntime(stored, created.session_id)

    return stored
  }

  async loadSession(id: SessionId): Promise<SessionTranscript> {
    // One session, fetched as one session. Reading a page and searching it for
    // this id both sent `limit=200` — past the server's cap of 100, so it 422'd
    // — and pulled dozens of unrelated rows to use one.
    //
    // Both calls tolerate a 404, because a *brand-new* session genuinely is not
    // there: Hermes persists a session once it has content, so everything about
    // one created seconds ago 404s until its first turn lands. That is an empty
    // transcript, not a failure, and reporting it as one left an error banner
    // pinned above a chat that was working perfectly.
    //
    // Which is also why a 404 alone cannot say a session is *gone*. That takes
    // all three answers agreeing: no transcript, no record, and the gateway
    // itself refusing to resume it. A resume that failed for want of a socket
    // is not a refusal, and a session created on this connection never asks.
    const gone = { messages: false, info: false, resume: false }

    const [messages, info] = await Promise.all([
      this.rest.sessionMessages(id).catch(error => {
        const empty = emptyOn404(error)

        gone.messages = true

        return empty
      }),
      this.rest.session(id).catch(error => {
        gone.info = error instanceof HermesRestError && error.status === 404

        return null
      }),
      // Resume alongside the transcript, not for the runtime id — for the
      // approval snapshot it carries. Idempotent and cheap on a live session,
      // and it is the only way to learn about a prompt raised while the app was
      // closed. A failure here must not fail the load.
      this.runtimeIdFor(id).catch(error => {
        gone.resume = error instanceof JsonRpcGatewayError

        return null
      })
    ])

    return {
      sessionId: id,
      // Same fallback the list uses, so a session does not change name when you
      // open it.
      title: usableTitle(info?.title, (info?.preview ?? '').trim()),
      model: info?.model ?? null,
      entries: toTranscriptEntries(messages.messages),
      usage: info
        ? { inputTokens: info.input_tokens, outputTokens: info.output_tokens, costUsd: info.actual_cost_usd ?? undefined }
        : null,
      pendingApproval: this.pendingApprovals.get(id) ?? null,
      pendingClarify: this.pendingClarifies.get(id) ?? null,
      ...(gone.messages && gone.info && gone.resume ? { missing: true } : {})
    }
  }

  deleteSession(id: SessionId): Promise<void> {
    return this.rest.deleteSession(id)
  }

  renameSession(id: SessionId, title: string): Promise<void> {
    return this.rest.updateSession(id, { title })
  }

  async searchSessions(query: string): Promise<SessionSearchHit[]> {
    if (!query.trim()) return []

    const response = await this.rest.searchSessions(query)

    return response.results.map(result => toSearchHit(result, query))
  }

  // --- Turns --------------------------------------------------------------

  async prompt(id: SessionId, content: ContentBlock[]): Promise<PromptResult> {
    const text = content
      .filter(block => block.kind === 'text')
      .map(block => block.text ?? '')
      .join('\n')
      .trim()

    const images = content.filter(block => block.kind === 'image' && block.uri)

    if (!text && images.length === 0) return NO_IMAGES

    const runtimeId = await this.runtimeIdFor(id)

    // Attach, then submit — in that order, and awaited.
    //
    // The gateway has no way to take an image *in* `prompt.submit`. An attach
    // queues the file on the session and the next submit consumes the queue
    // (`_enqueue_prompt` claims `attached_images` and clears it), so a submit
    // that overtakes an attach sends the text alone and leaves the image to
    // ambush whatever the user types next.
    const stored: StoredImage[] = []

    for (const block of images) {
      const name = await this.attachImage(runtimeId, block)

      if (name) stored.push({ name, sourceUri: block.uri as string })
    }

    const submitted = await this.gateway.request<{ status?: string }>(
      'prompt.submit',
      // An image with no caption is a real message — "what is this?" is implied
      // — but the host reads an empty `text` as nothing to do. Say the implied
      // thing rather than dropping a turn the user meant to send.
      { session_id: runtimeId, text: text || IMPLIED_IMAGE_PROMPT },
      PROMPT_SUBMIT_TIMEOUT_MS
    )

    return { images: stored, status: toPromptStatus(submitted?.status) }
  }

  /**
   * Upload one image and return the filename the host stored it as.
   *
   * `image.attach_bytes` is the remote-client path: the phone's file exists
   * only on the phone, so the bytes go up base64 and the gateway writes them
   * into its own images dir. Everything past that — the model's native image
   * content, the `@image:` ref on the persisted turn — is the same pipeline a
   * local paste goes through.
   */
  private async attachImage(runtimeId: string, block: ContentBlock): Promise<string | null> {
    const uri = block.uri as string
    const base64 = uri.startsWith('data:') ? uri.slice(uri.indexOf(',') + 1) : await new File(uri).base64()

    const attached = await this.gateway.request<{ attached?: boolean; path?: string }>(
      'image.attach_bytes',
      {
        session_id: runtimeId,
        content_base64: base64,
        ...(block.name ? { filename: block.name } : {})
      },
      IMAGE_ATTACH_TIMEOUT_MS
    )

    if (!attached?.path) return null

    return attached.path.replace(/^.*[/\\]/, '')
  }

  async cancel(id: SessionId): Promise<void> {
    const runtimeId = this.runtimeByStored.get(id)

    // Nothing to interrupt if it was never resumed — and resuming here just to
    // cancel would start the very session the user is trying to stop.
    if (!runtimeId) return

    await this.gateway.request('session.interrupt', { session_id: runtimeId })
  }

  async respondToPermission(reqId: string, outcome: PermissionOutcome, sessionId?: SessionId): Promise<void> {
    // Under the runtime id, like every other RPC — the gateway looks the
    // session up by it and answers `4001 session not found` for a stored one.
    // This sent the stored id, so every Allow ever tapped was refused, and the
    // caller was not looking: the card vanished, the host went on waiting,
    // `approvals.timeout` denied the command, and the agent asked again.
    const runtimeId = sessionId ? await this.runtimeIdFor(sessionId) : undefined
    const result = await this.gateway.request<{ resolved?: number }>('approval.respond', {
      choice: OUTCOME_TO_CHOICE[outcome],
      request_id: reqId,
      ...(runtimeId ? { session_id: runtimeId } : {})
    })

    // The host answers with how many it resolved, and zero is not success: the
    // request was already answered elsewhere or has expired, and a reply that
    // reached the host but moved nothing must not look like one that did.
    if (result?.resolved === 0) {
      throw new Error('the host has no approval waiting under that id — it was answered elsewhere, or expired')
    }
  }

  async respondToClarify(reqId: string, answer: string): Promise<void> {
    await this.gateway.request('clarify.respond', { request_id: reqId, answer })
  }

  // --- Live stream --------------------------------------------------------

  subscribe(id: SessionId, sink: (u: SessionUpdate) => void): Unsubscribe {
    // Resolve the runtime id now rather than at first prompt, so a turn started
    // from elsewhere — a cron job, the desktop app — streams into this view too.
    //
    // Only when there is a socket to ask over. `useConnection` publishes a new
    // backend to React *before* it dials, so on a reconnect this runs against a
    // gateway that is not open yet: the resume threw "not connected", the throw
    // was swallowed here, and nothing ever asked again. The session then had no
    // runtime id for the whole life of that connection, so every event named an
    // id that matched no sink and the chat went permanently silent — a turn
    // still running showed no thinking indicator, no tokens and no completion,
    // and only reopening the screen brought it back.
    //
    // `connect` re-mints for everything being watched, so a subscription made
    // before the socket is up is picked up there rather than lost here.
    if (this.state.get() === 'open') void this.runtimeIdFor(id).catch(() => undefined)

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

  // --- Capability-gated surfaces -----------------------------------------

  /**
   * `/api/logs` returns raw log lines, not structured events. They are parsed
   * into rows on a best-effort basis; the live socket is the authoritative
   * source of structured events, and this is what fills the screen before any
   * arrive.
   */
  async listEvents(limit = 200): Promise<EventRecord[]> {
    const { lines } = await this.rest.logs(limit)

    return lines
      .filter(line => line.trim().length > 0)
      .map((line, index) => parseLogLine(line, index))
      .reverse()
  }

  async listMcpServers(): Promise<McpServerStatus[]> {
    const { servers } = await this.rest.mcpServers()

    return servers.map(server => ({
      name: server.name,
      enabled: server.enabled,
      transport: server.transport,
      toolCount: server.tools?.length ?? 0,
      tools: server.tools
    }))
  }

  async listSkills(): Promise<SkillSummary[]> {
    const skills = await this.rest.skills()

    return skills.map(skill => ({
      name: skill.name,
      category: skill.category,
      description: skill.description,
      enabled: skill.enabled,
      provenance: skill.provenance ?? 'unknown'
    }))
  }

  async getModel(): Promise<string | null> {
    // Profile-scoped like every other REST call, so this is *this agent's*
    // default rather than the host's launch profile.
    const info = await this.rest.modelInfo()

    return info.model?.trim() || null
  }

  async listModels(): Promise<ModelOption[]> {
    const [options, info] = await Promise.all([this.rest.modelOptions(), this.rest.modelInfo()])

    // Two reports of the same fact, and they do not always agree. `/model/info`
    // answers with the *resolved* runtime identity — provider `custom` for a
    // named proxy entry, the routed id it forwards — while the options payload
    // names the pick in the same namespace as the rows it is listing. Matching
    // either is what gets a row ticked on a host whose model is reached through
    // an aggregator, where the two spellings differ.
    const current = { model: options.model ?? info.model, provider: options.provider ?? info.provider }

    return (options.providers ?? []).flatMap(provider =>
      (provider.models ?? []).map(model => ({
        id: model,
        provider: provider.slug,
        selected:
          (model === current.model && provider.slug === current.provider) ||
          (model === info.model && provider.slug === info.provider)
      }))
    )
  }

  async setModel(option: ModelOption): Promise<void> {
    await this.rest.request('/api/model/set', {
      method: 'POST',
      body: { scope: 'main', provider: option.provider, model: option.id }
    })
  }

  /**
   * The per-session model switch (§7.11).
   *
   * `config.set` with a `session_id`, which is the same method the approval
   * policy goes through — the host reads `key: 'model'` and routes it into its
   * own `/model` machinery rather than writing a config value. Without a
   * session id that call rewrites the *profile* default, so the id is not
   * optional here even though the wire format would accept its absence.
   *
   * Resolved through `runtimeIdFor`, which resumes the session if it is not
   * live: the host looks the id up in its live-session map, and a miss falls
   * through to the profile-wide branch — the one outcome this must never
   * produce by accident.
   */
  async setSessionModel(id: SessionId, option: ModelOption): Promise<ModelSwitch> {
    const runtimeId = await this.runtimeIdFor(id)

    const result = await this.gateway.request<{
      value?: string
      warning?: string
      deferred?: boolean
      confirm_required?: boolean
      confirm_message?: string
    }>('config.set', {
      key: 'model',
      // The raw `/model` argument string, which is what the host parses.
      // `--provider` rather than a `vendor/model` slug: it names the provider
      // unambiguously, and an explicit one lets the host resolve the pick
      // without having to build the agent first.
      value: `${option.id} --provider ${option.provider}`,
      session_id: runtimeId
    })

    // A model the host wants confirmed (an expensive one) comes back as a
    // question, not a switch. Surfaced as an error rather than silently
    // re-sent with the confirm flag — the point of the prompt is that someone
    // agrees to the bill.
    if (result?.confirm_required) {
      throw new Error(result.confirm_message || `${option.id} needs confirming before it can be used.`)
    }

    return {
      model: String(result?.value ?? option.id),
      deferred: result?.deferred === true,
      warning: String(result?.warning ?? '')
    }
  }

  async getApprovalPolicy(): Promise<ApprovalPolicy> {
    const result = await this.gateway.request<{ value?: string }>('config.get', { key: APPROVAL_MODE_KEY })

    return POLICY_FROM_MODE[String(result?.value ?? '')] ?? 'destructive'
  }

  async setApprovalPolicy(policy: ApprovalPolicy): Promise<void> {
    await this.gateway.request('config.set', { key: APPROVAL_MODE_KEY, value: POLICY_TO_MODE[policy] })
  }

  /**
   * Settings, rendered from the schema the server publishes.
   *
   * The schema describes the fields; `/api/config` holds the values. Neither is
   * useful alone, so they are read together and zipped here — a field the
   * schema declares but the config has not set yet shows as empty rather than
   * being dropped.
   */
  async listConfigFields(): Promise<ConfigField[]> {
    const [schema, record] = await Promise.all([this.rest.configSchema(), this.rest.configRecord()])

    const order = schema.category_order ?? []

    return Object.entries(schema.fields)
      .map(([key, field]) => ({
        key,
        category: field.category ?? 'General',
        description: field.description ?? '',
        type: field.type ?? 'string',
        options: (field.options ?? []).map(option => String(option)),
        value: record[key] === undefined || record[key] === null ? '' : String(record[key])
      }))
      .sort((a, b) => {
        const byCategory = categoryRank(a.category, order) - categoryRank(b.category, order)

        return byCategory !== 0 ? byCategory : a.key.localeCompare(b.key)
      })
  }

  /**
   * Written through the gateway's per-key `config.set`, not `PUT /api/config`.
   *
   * The REST route replaces the whole config record, so writing one field
   * through it means read-modify-write — and any setting changed elsewhere
   * between the read and the write is silently reverted. Per-key avoids that
   * entirely. Values are strings because that is what the RPC takes.
   */
  async setConfigValue(key: string, value: string): Promise<void> {
    await this.gateway.request('config.set', { key, value })
  }

  async listScheduledJobs(): Promise<ScheduledJob[]> {
    return (await this.rest.cronJobs()).map(toScheduledJob)
  }

  async listScheduledJobRuns(id: string, limit = 20): Promise<ScheduledJobRun[]> {
    return (await this.rest.cronJobRuns(id, limit)).runs.map(toScheduledJobRun)
  }

  async createScheduledJob(draft: ScheduledJobDraft): Promise<ScheduledJob> {
    return toScheduledJob(await this.rest.cronCreate(toCreatePayload(draft)))
  }

  async updateScheduledJob(id: string, update: ScheduledJobUpdate): Promise<ScheduledJob> {
    return toScheduledJob(await this.rest.cronUpdate(id, toUpdatePayload(update)))
  }

  async deleteScheduledJob(id: string): Promise<void> {
    await this.rest.cronDelete(id)
  }

  async setScheduledJobEnabled(id: string, enabled: boolean): Promise<void> {
    await (enabled ? this.rest.cronResume(id) : this.rest.cronPause(id))
  }

  async triggerScheduledJob(id: string): Promise<void> {
    await this.rest.cronTrigger(id)
  }

  async listDeliveryTargets(): Promise<DeliveryTarget[]> {
    return (await this.rest.cronDeliveryTargets()).targets.map(toDeliveryTarget)
  }

  async registerPushDevice(registration: PushDeviceRegistration): Promise<void> {
    await this.rest.registerPush({
      token: registration.token,
      agentId: registration.agentId,
      platform: registration.platform,
      label: registration.label,
      prefs: registration.prefs
    })
  }

  async unregisterPushDevice(token: string): Promise<void> {
    await this.rest.unregisterPush(token)
  }

  async transcribe(dataUrl: string, mimeType: string): Promise<string> {
    const result = await this.rest.transcribe(dataUrl, mimeType)

    if (!result.ok) throw new Error('The agent could not transcribe that clip.')

    return result.transcript
  }

  async speak(text: string): Promise<{ dataUrl: string; mimeType: string }> {
    const result = await this.rest.speak(text)

    if (!result.ok) throw new Error('The agent could not synthesise that text.')

    return { dataUrl: result.data_url, mimeType: result.mime_type }
  }

  // --- Artifacts ----------------------------------------------------------

  async listArtifacts(query: ArtifactQuery = {}): Promise<ArtifactPage> {
    const page = await this.rest.listArtifacts({
      session: query.sessionId,
      project: query.projectId,
      kind: query.kind,
      limit: query.limit ?? 100,
      offset: query.offset
    })

    return { artifacts: page.artifacts.map(toArtifact), total: Number(page.total) || 0 }
  }

  async getArtifact(id: string): Promise<Artifact> {
    return toArtifact(await this.rest.artifact(id))
  }

  async listArtifactVersions(id: string): Promise<ArtifactVersion[]> {
    const result = await this.rest.artifactVersions(id)

    return (result.versions ?? []).map(toArtifactVersion)
  }

  readArtifact(id: string, version: number): Promise<ArtifactBytes> {
    return this.rest.artifactBytes(id, version)
  }

  readArtifactThumbnail(id: string, version: number): Promise<ArtifactBytes> {
    return this.rest.artifactThumbnail(id, version)
  }

  /**
   * Same read path as `attachImage`: the phone's file exists only on the
   * phone, so the bytes go up base64 in a data URL. The picture was downscaled
   * before it was ever sent, so this is a few hundred KB, not a photo.
   */
  async uploadArtifact(upload: ArtifactUpload): Promise<Artifact> {
    const dataUrl = upload.uri.startsWith('data:')
      ? upload.uri
      : `data:${upload.mimeType};base64,${await new File(upload.uri).base64()}`

    const result = await this.rest.uploadArtifact({
      name: upload.name,
      ...(upload.title ? { title: upload.title } : {}),
      mimeType: upload.mimeType,
      sessionId: upload.sessionId,
      dataUrl
    })

    return toArtifact(result.artifact)
  }

  async renameArtifact(id: string, title: string | null): Promise<Artifact> {
    return toArtifact((await this.rest.retitleArtifact(id, title)).artifact)
  }

  deleteArtifact(id: string): Promise<void> {
    return this.rest.deleteArtifact(id)
  }

  async shareArtifact(id: string, options: { expiresInHours?: number } = {}): Promise<ArtifactShare> {
    const result = await this.rest.shareArtifact(id, options.expiresInHours ? { expiresInHours: options.expiresInHours } : {})
    const share = toArtifact(result.artifact).share

    if (!share) throw new Error('The host did not return a share link.')

    return share
  }

  unshareArtifact(id: string): Promise<void> {
    return this.rest.unshareArtifact(id)
  }

  // --- Apps ---------------------------------------------------------------

  async getApp(id: string): Promise<AppManifest> {
    // The profile this backend speaks for is the one the host looked the app
    // up under, so an app found here was built by this agent. No profile is
    // Hermes's primary one.
    const manifest = parseAppManifest(await this.rest.app(id), !this.config.profile || this.config.profile === 'default')

    if (!manifest) throw new Error('The host described this app in a way this version of Polyflow Agents will not run.')

    return manifest
  }

  readAppFile(id: string, version: number, path: string): Promise<ArtifactBytes> {
    return this.rest.appFile(id, version, path)
  }

  async listAppDataKeys(id: string): Promise<string[]> {
    const result = await this.rest.appDataKeys(id)

    return Array.isArray(result?.keys) ? result.keys.filter(key => typeof key === 'string') : []
  }

  async getAppData(id: string, key: string): Promise<unknown> {
    try {
      return (await this.rest.appData(id, key)).value ?? null
    } catch (error) {
      // Nothing kept under the key is an answer, not a failure.
      if (error instanceof HermesRestError && error.status === 404) return null

      throw error
    }
  }

  setAppData(id: string, key: string, value: unknown): Promise<void> {
    return this.rest.putAppData(id, key, value)
  }

  deleteAppData(id: string, key: string): Promise<void> {
    return this.rest.deleteAppData(id, key)
  }

  // --- Projects -----------------------------------------------------------

  async listProjects(): Promise<Project[]> {
    return toProjects(await this.rest.listProjects())
  }

  async createProject(name: string): Promise<Project> {
    return toProjectResult(await this.rest.createProject(name))
  }

  async updateProject(id: string, patch: ProjectPatch): Promise<Project> {
    return toProjectResult(
      await this.rest.updateProject(id, {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}),
        ...(patch.handoff !== undefined ? { handoff: patch.handoff } : {})
      })
    )
  }

  deleteProject(id: string): Promise<void> {
    return this.rest.deleteProject(id)
  }

  // --- Hand-offs (§7.22) --------------------------------------------------

  async listHandoffs(sessionId: SessionId): Promise<HandoffRequest[]> {
    return toHandoffRequests(await this.rest.listHandoffs(sessionId), Date.now())
  }

  async respondToHandoff(request: HandoffRequest, decision: HandoffDecision): Promise<void> {
    await this.rest.answerHandoff(request.id, decision, request.digest)
  }
}

const ARTIFACT_KINDS: ReadonlySet<string> = new Set<ArtifactKind>(['image', 'video', 'audio', 'document', 'code', 'data', 'app', 'other'])

/**
 * Coerce a row off the wire into the domain shape.
 *
 * The route is this repo's own, so the names already match; what this guards
 * is a *newer* host adding a kind this build does not know, which lands as
 * `other` rather than as a tile the screen cannot draw.
 */
function toArtifact(row: ArtifactRow): Artifact {
  const name = String(row.name ?? '')
  // A host from before titles sends none; the filename stands in, as it
  // always did, rather than a blank label.
  const title = String(row.title ?? '').trim()

  return {
    id: String(row.id),
    name,
    title: title || name || 'Artifact',
    titleCustom: row.titleCustom === true,
    kind: (ARTIFACT_KINDS.has(row.kind) ? row.kind : 'other') as ArtifactKind,
    mimeType: String(row.mimeType ?? 'application/octet-stream'),
    size: Number(row.size) || 0,
    sessionId: row.sessionId ? String(row.sessionId) : null,
    origin: (row.origin === 'upload' ? 'upload' : 'agent') as ArtifactOrigin,
    tool: row.tool ? String(row.tool) : null,
    sourcePath: row.sourcePath ? String(row.sourcePath) : null,
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || Number(row.createdAt) || 0,
    version: Number(row.version) || 1,
    share: row.share?.url
      ? {
          url: String(row.share.url),
          expiresAt: row.share.expiresAt === null || row.share.expiresAt === undefined ? null : Number(row.share.expiresAt),
          createdAt: row.share.createdAt === null || row.share.createdAt === undefined ? null : Number(row.share.createdAt)
        }
      : null
  }
}

function toArtifactVersion(row: ArtifactVersionRow): ArtifactVersion {
  const artifact = toArtifact(row)

  return { ...artifact, share: null, archivedAt: Number(row.archivedAt) || artifact.updatedAt }
}

/** Hermes's own key and vocabulary for the approval policy. */
const APPROVAL_MODE_KEY = 'approvals.mode'

const POLICY_TO_MODE: Record<ApprovalPolicy, string> = {
  nothing: 'off',
  destructive: 'smart',
  every_tool: 'manual'
}

const POLICY_FROM_MODE: Record<string, ApprovalPolicy> = {
  off: 'nothing',
  smart: 'destructive',
  manual: 'every_tool'
}

function categoryRank(category: string, order: string[]): number {
  const index = order.indexOf(category)

  // Categories the server did not rank sort after the ones it did, rather than
  // jumping to the front on a -1.
  return index === -1 ? order.length : index
}

/**
 * A missing transcript is empty, not broken — but only for a 404. Anything else
 * (401 after a session expires, 500, a dead host) still surfaces, because those
 * are failures the user needs to know about.
 */
function emptyOn404(error: unknown): { messages: [] ; session_id: string } {
  if (error instanceof HermesRestError && error.status === 404) {
    return { messages: [], session_id: '' }
  }

  throw error
}

const LOG_LINE = /^(?<time>[\d-]{10}[ T][\d:]{8})\S*\s+(?<level>[A-Z]+)\s+(?<rest>.*)$/

/** Best-effort structure over a raw log line; unparseable lines still show. */
/**
 * What the host did with a submit, in the app's terms.
 *
 * Hermes answers `streaming` for a turn it started, `queued` for one it will
 * run after the current turn, and `redirected` or `steered` for text it folded
 * into the running turn as a correction. Unknown answers read as started —
 * the safe default, since it is what every reply used to be assumed to be.
 */
function toPromptStatus(status: string | undefined): PromptStatus {
  if (status === 'queued') return 'queued'
  if (status === 'redirected' || status === 'steered') return 'redirected'

  return 'started'
}

function parseLogLine(line: string, index: number): EventRecord {
  const match = LOG_LINE.exec(line)
  const at = match?.groups?.time ? Date.parse(match.groups.time.replace(' ', 'T')) : Number.NaN
  const level = match?.groups?.level ?? ''
  const rest = match?.groups?.rest ?? line

  return {
    id: `log-${index}`,
    at: Number.isNaN(at) ? 0 : at,
    name: level ? level.toLowerCase() : 'log',
    detail: rest.trim(),
    status: level === 'ERROR' || level === 'CRITICAL' ? 'error' : level === 'WARNING' ? 'info' : 'info',
    payload: line
  }
}
