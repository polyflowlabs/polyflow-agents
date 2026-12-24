import { router, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type RefAttributes } from 'react'
import { ActivityIndicator, Alert, Linking, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { WebView as WebViewClass, WebViewMessageEvent, WebViewNavigation, WebViewProps } from 'react-native-webview'
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes'

import { askAgentOnce, isAskError } from '@/apps/ask'
import { APP_BRIDGE_SCRIPT, askPrompt, createBridgeLimiter, createFloodGate, lookScript, parseBridgeMessage, replyScript, type BridgeCall } from '@/apps/bridge'
import { buildAppCsp } from '@/apps/csp'
import { requestableDomains } from '@/apps/domains'
import { effectiveDomains, grantFor, undecidedDomains } from '@/apps/grants'
import { isAppPageUrl, judgeAppNavigation, type AppNavigationRules } from '@/apps/navigation'
import { appPages, type AgentBackend, type AppManifest, type SessionId } from '@/domain'
import { deleteAppCache, prepareApp, type PreparedApp } from '@/platform/app-cache'
import { useBackend } from '@/state/ConnectionProvider'
import { useAgentScopedRoute } from '@/state/agent-scope'
import { useSelectedAgent, useSelectedServer } from '@/state/agents'
import { useAppGrants } from '@/state/app-grants'
import { artifactsNotInstalled, useApp, useArtifactActions } from '@/state/artifacts'
import { withAgent } from '@/ui/components/AgentGate'
import { Card, Divider } from '@/ui/components/Card'
import { Icon } from '@/ui/components/Icon'
import { IconButton } from '@/ui/components/IconButton'
import { Sheet } from '@/ui/components/Sheet'
import { Text } from '@/ui/components/Text'
import { Toggle } from '@/ui/components/Toggle'
import { useTheme } from '@/ui/ThemeProvider'

/** How many times one opening of an app may ask to open a link the person turned down. */
const MAX_LINKS_DECLINED = 3

/**
 * The web view, loaded when an app is opened rather than with the screen's
 * module — the same reason `expo-sharing` is on the artifact screen: a
 * native module resolves at import, and a build without it should still
 * open everything else.
 */
type WebViewComponent = ComponentType<WebViewProps & RefAttributes<WebViewClass>>

async function loadWebView(): Promise<WebViewComponent | null> {
  try {
    return (await import('react-native-webview')).WebView as unknown as WebViewComponent
  } catch {
    return null
  }
}

/** A REST status on a thrown error, read structurally (`state/artifacts.ts` does the same). */
function statusOf(error: unknown): number | null {
  const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : null

  return typeof status === 'number' ? status : null
}

/**
 * What a failed storage call tells the app.
 *
 * One of three fixed sentences, never the error's own text: that text can
 * name the host and its address, and the page must not learn either.
 */
function storageFailure(error: unknown): string {
  const status = statusOf(error)

  if (status === 413) return 'That is more than an app may store.'
  if (status === 400 || status === 422) return 'That key or value cannot be stored.'

  return 'Storage could not be reached.'
}

/** How one attempt to run the app came out. `key` names the attempt, so an outcome is never read as a later attempt's. */
type Outcome = { key: string } & ({ phase: 'running'; run: PreparedApp; token: number } | { phase: 'failed'; message: string } | { phase: 'stopped'; message: string })

/** What belongs to one run of the page, replaced when it is loaded afresh. */
interface Run {
  token: number
  limiter: ReturnType<typeof createBridgeLimiter>
  flooded: () => boolean
  abort: AbortController
  conversation: Promise<SessionId> | null
  /** Links the person turned down, and whether one is being asked about now. */
  declined: number
  offering: boolean
}

let runs = 0

const newRun = (): Run => ({ token: ++runs, limiter: createBridgeLimiter(), flooded: createFloodGate(), abort: new AbortController(), conversation: null, declined: 0, offering: false })

/**
 * An app the agent built, running (`docs/artifacts.md` §8).
 *
 * The screen is the app's whole world, and it treats the app as hostile
 * code: something a model wrote, possibly after reading something written
 * to steer it. So the page gets a folder of its own files and nothing
 * else —
 *
 * - no address, cookie or credential of the host: the files were fetched
 *   by this screen through the backend and are opened from the phone's
 *   disk;
 * - no network but the domains the person allowed, written into the policy
 *   at the top of every page (`apps/csp.ts`) and nowhere else;
 * - nowhere to go: every navigation is judged (`apps/navigation.ts`), a web
 *   link is offered to the system browser after a question, and a web view
 *   found anywhere but the app's own pages is shut;
 * - one way to ask for anything: messages to this screen
 *   (`apps/bridge.ts`), each parsed, bounded and counted here before a
 *   byte of it reaches the backend.
 *
 * The bar across the top is drawn by this screen, above the web view rather
 * than over it, so nothing a page draws can cover the way out or the sign
 * that it is talking to the agent.
 */
function AppScreen() {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const agent = useSelectedAgent()
  const server = useSelectedServer()
  const backend = useBackend()
  const { id: routeId } = useLocalSearchParams<{ id: string }>()
  const id = routeId ?? ''
  const scope = agent.scope ?? ''

  const stale = useAgentScopedRoute()
  const liveBackend = stale ? null : backend
  const query = useApp(scope, liveBackend, id)
  const manifest = query.data ?? null
  const actions = useArtifactActions(scope, backend)

  const hydrate = useAppGrants(state => state.hydrate)
  const hydrated = useAppGrants(state => state.hydrated)
  const grants = useAppGrants(state => state.grants)
  const decide = useAppGrants(state => state.decide)
  const forget = useAppGrants(state => state.forget)

  useEffect(() => {
    void hydrate()
  }, [hydrate])

  // What the app asks for, what the person has said, and what that leaves.
  const requestable = useMemo(() => requestableDomains(manifest?.domains ?? [], server.host), [manifest?.domains, server.host])
  const grant = grantFor(grants, agent.id, id)
  const granted = useMemo(() => effectiveDomains(grant, requestable), [grant, requestable])
  const undecided = useMemo(() => undecidedDomains(grant, requestable), [grant, requestable])
  const grantedKey = granted.join(' ')

  /** "Not now" holds for this opening only: the app runs without, and is asked about again next time. */
  const [putOff, setPutOff] = useState(false)
  const [sheet, setSheet] = useState<'menu' | 'permissions' | null>(null)
  const mustAsk = Boolean(manifest) && hydrated && undecided.length > 0 && !putOff

  const [WebView, setWebView] = useState<WebViewComponent | null>(null)
  const [webViewMissing, setWebViewMissing] = useState(false)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [reloads, setReloads] = useState(0)
  /** The run that is waiting on the agent, by its token. */
  const [asking, setAsking] = useState<number | null>(null)

  const web = useRef<WebViewClass>(null)
  /** The backend this opening may use: null the moment the screen is no longer this agent's. */
  const live = useRef<AgentBackend | null>(liveBackend)

  useLayoutEffect(() => {
    live.current = liveBackend
  }, [liveBackend])

  const session = useRef<Run | null>(null)

  /** Cancel what the page had asked, and start counting afresh for the next one. */
  const endRun = useCallback((): Run => {
    session.current?.abort.abort()
    session.current = newRun()

    return session.current
  }, [])

  // Leaving the screen cancels whatever the app had asked.
  useEffect(() => () => session.current?.abort.abort(), [])

  useEffect(() => {
    let cancelled = false

    void loadWebView().then(component => {
      if (cancelled) return
      if (component) setWebView(() => component)
      else setWebViewMissing(true)
    })

    return () => {
      cancelled = true
    }
  }, [])

  const version = manifest?.version ?? 0
  /** Names one attempt to run the app: this version, with these grants, this time. */
  const runKey = `${id}|${version}|${grantedKey}|${reloads}`

  // Lay the app out and run it — again whenever its version, or what it has
  // been allowed, changes. The policy is written into the pages, so a
  // changed grant is a rebuilt folder and a fresh page, not a live switch.
  useEffect(() => {
    // A question on the table stops whatever was running: the page under it
    // may be the version that was not asked about.
    const run = endRun()

    if (!manifest || !hydrated || mustAsk || !live.current) return

    let cancelled = false
    const from = live.current

    prepareApp({
      agentId: agent.id,
      manifest,
      csp: buildAppCsp(granted),
      read: path => from.readAppFile(manifest.id, manifest.version, path)
    })
      .then(prepared => {
        if (!cancelled) setOutcome({ key: runKey, phase: 'running', run: prepared, token: run.token })
      })
      .catch((error: unknown) => {
        if (!cancelled) setOutcome({ key: runKey, phase: 'failed', message: String((error as Error).message || 'The app could not be loaded.') })
      })

    return () => {
      cancelled = true
    }
    // `manifest` and `granted` are named by what identifies them: a refetch
    // that returns the same version must not restart a running app.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id, runKey, hydrated, mustAsk, endRun])

  /** The outcome of *this* attempt; an earlier attempt's is nothing, which reads as still preparing. */
  const opening = outcome?.key === runKey ? outcome : null

  const rules: AppNavigationRules | null = useMemo(
    () => (opening?.phase === 'running' && manifest ? { rootMarker: opening.run.rootMarker, pages: appPages(manifest), granted } : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [opening, version, grantedKey]
  )

  /** Shut the page: it is somewhere, or doing something, an app does not. */
  const stop = useCallback(
    (message: string) => {
      endRun()
      setOutcome({ key: runKey, phase: 'stopped', message })
    },
    [endRun, runKey]
  )

  const offerLink = useCallback((url: string, host: string) => {
    const current = session.current

    if (!current || current.offering || current.declined >= MAX_LINKS_DECLINED) return

    current.offering = true

    const shown = url.length > 300 ? `${url.slice(0, 300)}…` : url
    const done = (declined: boolean) => () => {
      current.offering = false

      if (declined) current.declined += 1
      else void Linking.openURL(url).catch(() => undefined)
    }

    Alert.alert(
      `Open ${host} in your browser?`,
      `The app wants to open this address. Everything in it, including anything after a "?", is sent to that site.\n\n${shown}`,
      [
        { text: "Don't open", style: 'cancel', onPress: done(true) },
        { text: 'Open', onPress: done(false) }
      ],
      { cancelable: true, onDismiss: done(true) }
    )
  }, [])

  /** The answer to "may the web view load this?". Anything but one of the app's own pages is no. */
  const judge = useCallback(
    (request: Pick<ShouldStartLoadRequest, 'url'> & { isTopFrame?: boolean }): boolean => {
      if (!rules) return false

      const verdict = judgeAppNavigation({ url: request.url, isTopFrame: request.isTopFrame }, rules)

      if (verdict.action === 'allow') return true
      if (verdict.action === 'external') offerLink(verdict.url, verdict.host)

      return false
    },
    [rules, offerLink]
  )

  /** The check after the fact: wherever the web view says it is must be one of the app's pages. */
  const watch = useCallback(
    (navigation: Pick<WebViewNavigation, 'url'>) => {
      if (!rules || !navigation.url || navigation.url === 'about:blank') return
      if (!isAppPageUrl(navigation.url, rules)) stop('This app tried to leave its own pages, so it was closed.')
    },
    [rules, stop]
  )

  const answer = useCallback(
    async (call: BridgeCall, app: AppManifest, current: Run): Promise<unknown> => {
      const from = live.current

      if (!from) throw new Error('The app is no longer connected.')

      switch (call.method) {
        case 'storage.get':
          return from.getAppData(app.id, call.key).catch((error: unknown) => Promise.reject(new Error(storageFailure(error))))

        case 'storage.set':
          await from.setAppData(app.id, call.key, call.value).catch((error: unknown) => Promise.reject(new Error(storageFailure(error))))

          return null

        case 'storage.remove':
          await from.deleteAppData(app.id, call.key).catch((error: unknown) => Promise.reject(new Error(storageFailure(error))))

          return null

        case 'storage.keys':
          return from.listAppDataKeys(app.id).catch((error: unknown) => Promise.reject(new Error(storageFailure(error))))

        case 'ask': {
          setAsking(current.token)

          try {
            // One conversation per opening of the app, made when it first
            // asks: the app's own, never the one the person is having, and
            // on the backend the app was loaded through — the agent that
            // built it. It stays in History, which is where a person can
            // read what an app has been asking.
            current.conversation ??= from.createSession({ title: `App: ${app.name}`.slice(0, 80) })

            const conversation = await current.conversation

            return await askAgentOnce(from, conversation, askPrompt(app.name, call.prompt), { signal: current.abort.signal })
          } catch (error) {
            // A conversation that could not be made is tried again next time.
            if (!isAskError(error)) current.conversation = null

            throw new Error(isAskError(error) ? error.message : 'The agent could not be reached.')
          } finally {
            setAsking(token => (token === current.token ? null : token))
          }
        }

        case 'app.info':
          return { id: app.id, name: app.name, version: app.version, theme: theme.dark ? 'dark' : 'light' }

        case 'close':
          router.back()

          return null
      }
    },
    [theme.dark]
  )

  const onMessage = useCallback(
    (event: WebViewMessageEvent) => {
      const current = session.current

      if (!current || !rules || !manifest || opening?.phase !== 'running' || opening.token !== current.token) return

      if (current.flooded()) {
        stop('This app sent far more requests than an app should, so it was closed.')

        return
      }

      // A message from anywhere but one of the app's own pages is not the app.
      if (!isAppPageUrl(event.nativeEvent.url, rules)) return

      const message = parseBridgeMessage(event.nativeEvent.data)

      if (message.kind === 'ignore') return

      const reply = (script: string) => {
        if (session.current === current) web.current?.injectJavaScript(script)
      }

      if (message.kind === 'reject') {
        reply(replyScript({ id: message.id, ok: false, error: message.error }))

        return
      }

      const { call } = message
      const refusal = current.limiter.begin(call.method)

      if (refusal) {
        reply(replyScript({ id: call.id, ok: false, error: refusal }))

        return
      }

      answer(call, manifest, current)
        .then(
          value => reply(replyScript({ id: call.id, ok: true, value })),
          (error: unknown) => reply(replyScript({ id: call.id, ok: false, error: String((error as Error).message || 'The request failed.') }))
        )
        .finally(() => current.limiter.end(call.method))
    },
    [rules, manifest, opening, answer, stop]
  )

  // How the phone looks, for the page to follow: its theme, and the edges
  // under the phone's own furniture. The bar above the web view has the top,
  // so the page is told only of the other three. Sent with the bridge before
  // the page's first byte, and again here whenever either changes.
  const look = useMemo(
    () => lookScript({ theme: theme.dark ? 'dark' : 'light', top: 0, right: insets.right, bottom: insets.bottom, left: insets.left }),
    [theme.dark, insets.right, insets.bottom, insets.left]
  )

  useEffect(() => {
    web.current?.injectJavaScript(look)
  }, [look])

  const reload = () => {
    setSheet(null)
    setPutOff(false)
    setReloads(count => count + 1)
    void query.refetch()
  }

  const confirmDelete = () => {
    if (!manifest) return

    setSheet(null)

    Alert.alert('Delete this app?', `${manifest.name} and everything it has stored are removed from the host.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () =>
          actions.remove.mutate(manifest.id, {
            onSuccess: () => {
              forget(agent.id, manifest.id)
              deleteAppCache(agent.id, manifest.id)
              router.back()
            },
            onError: error => Alert.alert('Could not delete the app', String((error as Error).message))
          })
      }
    ])
  }

  const running = opening?.phase === 'running' && WebView && rules && !mustAsk ? opening : null
  const missing = query.error ? (artifactsNotInstalled(query.error) ? 'This app is no longer on the host.' : String((query.error as Error).message)) : null
  const trouble = webViewMissing
    ? 'Running an app needs a newer build of Polyflow.'
    : opening?.phase === 'failed' || opening?.phase === 'stopped'
      ? opening.message
      : !manifest
        ? missing
        : null

  return (
    <View style={[styles.screen, { backgroundColor: theme.color.bg }]}>
      <View style={[styles.bar, { paddingTop: insets.top, borderBottomColor: theme.color.border, backgroundColor: theme.color.bg }]}>
        <IconButton name="xmark" accessibilityLabel="Close the app" onPress={() => router.back()} />
        <View style={styles.barTitle}>
          <Text variant="rowLabelStrong" numberOfLines={1}>
            {manifest?.name ?? 'App'}
          </Text>
          {asking !== null && asking === running?.token ? (
            <View style={styles.asking} accessibilityLiveRegion="polite">
              <ActivityIndicator size="small" color={theme.color.secondary} />
              <Text variant="secondary" numberOfLines={1}>
                Asking the agent…
              </Text>
            </View>
          ) : null}
        </View>
        <IconButton name="ellipsis" accessibilityLabel="App menu" disabled={!manifest} onPress={() => setSheet('menu')} />
      </View>

      <View style={styles.stage}>
        {running && WebView ? (
          <WebView
            key={running.token}
            ref={web}
            source={{ uri: running.run.entryUri }}
            style={[styles.web, { backgroundColor: theme.color.bg }]}
            // Every navigation must come to `judge`. A narrower list here
            // would not be a narrower app: the library opens anything
            // *off* this list in another application, unasked.
            originWhitelist={['*']}
            onShouldStartLoadWithRequest={judge}
            onNavigationStateChange={watch}
            onLoadStart={event => watch(event.nativeEvent)}
            onOpenWindow={event => judge({ url: event.nativeEvent.targetUrl })}
            onMessage={onMessage}
            injectedJavaScriptBeforeContentLoaded={APP_BRIDGE_SCRIPT + look}
            injectedJavaScriptBeforeContentLoadedForMainFrameOnly
            // The folder of this run, and on iOS nothing beside it.
            allowingReadAccessToURL={running.run.rootUri}
            allowFileAccess
            allowFileAccessFromFileURLs={false}
            allowUniversalAccessFromFileURLs={false}
            // Nothing kept and nothing shared. Android's `incognito` would
            // also clear the cookie jar this app signs in to the host with,
            // so there the same is asked for piece by piece.
            incognito={Platform.OS === 'ios'}
            cacheEnabled={false}
            domStorageEnabled={false}
            sharedCookiesEnabled={false}
            thirdPartyCookiesEnabled={false}
            mixedContentMode="never"
            geolocationEnabled={false}
            mediaCapturePermissionGrantType="deny"
            javaScriptCanOpenWindowsAutomatically={false}
            setSupportMultipleWindows={false}
            allowsLinkPreview={false}
            allowsBackForwardNavigationGestures={false}
            dataDetectorTypes="none"
            webviewDebuggingEnabled={false}
            setBuiltInZoomControls={false}
            onFileDownload={() => undefined}
            onContentProcessDidTerminate={() => stop('The app stopped. Reload it from the menu.')}
            onRenderProcessGone={() => stop('The app stopped. Reload it from the menu.')}
            onError={() => setOutcome({ key: runKey, phase: 'failed', message: 'The app could not be shown.' })}
          />
        ) : trouble ? (
          <View style={styles.notice}>
            <Icon name="triangle-exclamation" size={26} color={theme.color.secondaryMuted} />
            <Text variant="secondary" style={styles.noticeText}>
              {trouble}
            </Text>
            {manifest ? (
              <Pressable accessibilityRole="button" onPress={reload} style={[styles.button, { borderColor: theme.color.border }]}>
                <Text variant="rowLabelStrong">Reload</Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          <ActivityIndicator color={theme.color.secondary} style={styles.loading} />
        )}
      </View>

      <Sheet visible={sheet === 'menu'} title={manifest?.name ?? 'App'} onDismiss={() => setSheet(null)} restFraction={0.5}>
        <View style={styles.sheetBody}>
          <Card>
            <MenuRow icon="rotate-right" label="Reload" onPress={reload} />
            <Divider />
            <MenuRow
              icon="shield-halved"
              label="Permissions"
              detail={requestable.length ? `${granted.length} of ${requestable.length} outside addresses allowed` : 'This app asks for no outside addresses'}
              onPress={() => setSheet('permissions')}
            />
            <Divider />
            <MenuRow icon="trash" label="Delete from host" destructive onPress={confirmDelete} />
          </Card>
          {manifest ? <Text variant="secondary" style={styles.sheetNote}>{`Version ${manifest.version}${manifest.description ? ` · ${manifest.description}` : ''}`}</Text> : null}
        </View>
      </Sheet>

      {manifest ? (
        <PermissionSheet
          visible={mustAsk || sheet === 'permissions'}
          first={mustAsk}
          manifest={manifest}
          requestable={requestable}
          granted={granted}
          undecided={undecided}
          onAllow={allowed => {
            decide(agent.id, manifest.id, { allowed, refused: requestable.filter(domain => !allowed.includes(domain)) })
            setSheet(null)
          }}
          onNotNow={() => {
            if (mustAsk) setPutOff(true)
            setSheet(null)
          }}
        />
      ) : null}
    </View>
  )
}

/**
 * The question (`docs/artifacts.md` §8.3): may this app reach these
 * addresses?
 *
 * Asked before the app first runs and whenever a new version names an
 * address not yet answered for; reachable afterwards from the menu, where
 * it is how an answer is changed. Each address is its own switch. "Allow"
 * keeps the switches as set — on is allowed, off is refused and not asked
 * about again. "Not now" answers nothing: the app runs without, and the
 * question comes back the next time it is opened.
 *
 * What it says depends on who built the app. For the host's primary agent
 * — the one that may read a person's private things — it says plainly what
 * the two halves add up to: an app that can ask that agent and reach an
 * outside address is a way out for whatever the agent can read.
 */
function PermissionSheet({
  visible,
  first,
  manifest,
  requestable,
  granted,
  undecided,
  onAllow,
  onNotNow
}: {
  visible: boolean
  first: boolean
  manifest: AppManifest
  requestable: string[]
  granted: string[]
  undecided: string[]
  onAllow: (allowed: string[]) => void
  onNotNow: () => void
}) {
  const theme = useTheme()
  const [chosen, setChosen] = useState<string[]>(granted)
  const [shown, setShown] = useState(visible)

  // Each time the sheet comes up, the switches start from what is already
  // allowed. A new address starts off: allowing is something a person does,
  // not something they fail to undo.
  if (visible !== shown) {
    setShown(visible)

    if (visible) setChosen(granted)
  }

  const toggle = (domain: string, on: boolean) => setChosen(current => (on ? [...current.filter(item => item !== domain), domain] : current.filter(item => item !== domain)))

  return (
    <Sheet visible={visible} title={first ? `${manifest.name} asks to reach the internet` : 'Permissions'} titleLines={2} onDismiss={onNotNow}>
      <ScrollView contentContainerStyle={styles.sheetBody}>
        {requestable.length === 0 ? (
          <Text variant="secondary">This app asks for no outside addresses. It cannot reach anything beyond this phone, except by asking its agent.</Text>
        ) : (
          <>
            <Text variant="secondary">
              Your agent built this app. It runs sealed on this phone and can reach only the addresses you allow here. Anything the app holds can be sent to an address you allow.
            </Text>

            {manifest.builtByPrimaryAgent ? (
              <Card style={{ ...styles.warning, borderColor: theme.color.error700 }}>
                <Text variant="rowLabelStrong" color={theme.color.error700}>
                  This app belongs to your private agent
                </Text>
                <Text variant="secondary">
                  That agent can read your mail and notes, and an app can ask its agent questions. An app that can both ask that agent and reach an outside address is a way
                  out for your private data. Allow an address only if you know what it is and why this app needs it.
                </Text>
              </Card>
            ) : (
              <Text variant="secondary">An app can also ask its agent questions, and pass on what the agent answers.</Text>
            )}

            <Card>
              {requestable.map((domain, index) => (
                <View key={domain}>
                  {index > 0 ? <Divider /> : null}
                  <View style={styles.domainRow}>
                    <View style={styles.domainBody}>
                      <Text variant="mono" numberOfLines={2}>
                        {domain}
                      </Text>
                      <Text variant="secondary">
                        {domain.startsWith('*.') ? 'Every address ending in this name' : undecided.includes(domain) ? 'Not answered yet' : granted.includes(domain) ? 'Allowed' : 'Refused'}
                      </Text>
                    </View>
                    <Toggle value={chosen.includes(domain)} onChange={on => toggle(domain, on)} label={`Allow ${domain}`} />
                  </View>
                </View>
              ))}
            </Card>

            <View style={styles.buttons}>
              <Pressable accessibilityRole="button" onPress={onNotNow} style={[styles.button, styles.buttonWide, { borderColor: theme.color.border }]}>
                <Text variant="rowLabelStrong">Not now</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => onAllow(chosen)}
                style={[styles.button, styles.buttonWide, { borderColor: theme.color.accentFill, backgroundColor: theme.color.accentFill }]}
              >
                <Text variant="rowLabelStrong" color="#ffffff">
                  {chosen.length === 0 ? 'Allow none' : chosen.length === requestable.length ? 'Allow' : `Allow ${chosen.length}`}
                </Text>
              </Pressable>
            </View>
          </>
        )}
      </ScrollView>
    </Sheet>
  )
}

function MenuRow({ icon, label, detail, destructive = false, onPress }: { icon: string; label: string; detail?: string; destructive?: boolean; onPress: () => void }) {
  const theme = useTheme()
  const tint = destructive ? theme.color.error700 : theme.color.secondaryDeep

  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.menuRow, pressed && { backgroundColor: theme.color.bgSubtle }]}>
      <View style={styles.menuIcon}>
        <Icon name={icon} size={15} color={tint} />
      </View>
      <View style={styles.menuBody}>
        <Text variant="rowLabelStrong" color={tint}>
          {label}
        </Text>
        {detail ? <Text variant="secondary">{detail}</Text> : null}
      </View>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  bar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  barTitle: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center', alignItems: 'center' },
  asking: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  stage: { flex: 1 },
  web: { flex: 1 },
  loading: { marginTop: 40 },
  notice: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingHorizontal: 32 },
  noticeText: { textAlign: 'center' },
  button: { minHeight: 44, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderRadius: 12 },
  buttonWide: { flex: 1 },
  buttons: { flexDirection: 'row', gap: 10 },
  sheetBody: { paddingHorizontal: 16, paddingBottom: 24, gap: 12 },
  sheetNote: { paddingHorizontal: 4 },
  warning: { padding: 13, gap: 4, borderWidth: 1 },
  domainRow: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 13, paddingVertical: 10 },
  domainBody: { flex: 1, minWidth: 0, gap: 2 },
  menuRow: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 11, paddingHorizontal: 13, paddingVertical: 11 },
  menuIcon: { width: 22, alignItems: 'center' },
  menuBody: { flex: 1, minWidth: 0, gap: 2 }
})

export default withAgent(AppScreen)
