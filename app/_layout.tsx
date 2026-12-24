// Must come first: the vendored gateway client needs a real `URL` and a
// `DOMException`, neither of which React Native ships (see the file's comment).
import '@/platform/polyfills'

import { Inter_400Regular, Inter_500Medium, Inter_600SemiBold } from '@expo-google-fonts/inter'
import { Outfit_500Medium } from '@expo-google-fonts/outfit'
import { SpaceMono_400Regular, SpaceMono_700Bold } from '@expo-google-fonts/space-mono'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import Constants from 'expo-constants'
import { useFonts } from 'expo-font'
import { router, Stack, usePathname } from 'expo-router'
import * as SplashScreen from 'expo-splash-screen'
import { StatusBar } from 'expo-status-bar'
import { useCallback, useEffect, useState } from 'react'
import { View } from 'react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { setVisibleSession } from '@/platform/notifications'
import { ConnectionProvider, useBackend } from '@/state/ConnectionProvider'
import { useAgents, useSelectedAgentOrNull, useSelectedServerOrNull } from '@/state/agents'
import { useNotificationRouting } from '@/state/notification-routing'
import { useNotificationTap } from '@/state/notification-tap'
import { visibleSessionFromPath } from '@/state/notification-presentation'
import { useCurrentProject, useProjectSelection, useProjectsState } from '@/state/projects'
import { useSessions } from '@/state/queries'
import { useSessionListSync } from '@/state/session-list-sync'
import { restoreQueryCache, startPersistingQueryCache } from '@/state/query-cache-persistence'
import { useSheet } from '@/state/sheet'
import { useSidebar } from '@/state/sidebar'
import { AppSheet } from '@/ui/components/AppSheet'
import { Sidebar } from '@/ui/components/Sidebar'
import { SidebarShell } from '@/ui/components/SidebarShell'
import { useIsDarkMode } from '@/state/theme-prefs'
import { ThemeProvider, useTheme } from '@/ui/ThemeProvider'
import { NEUTRAL_DARK, NEUTRAL_LIGHT } from '@/ui/theme'

void SplashScreen.preventAutoHideAsync()

// How long the fonts get before the app opens without them.
//
// `useFonts` never resolves its `loaded` flag on failure — it only sets the
// error — so waiting on `loaded` alone is a wait that can never end. Under
// Metro the fonts always arrived and that was invisible; served from an EAS
// Update's asset manifest, one that does not arrive held the splash screen
// open forever. The app degrades to system fonts; it does not refuse to open.
const FONT_TIMEOUT_MS = 4_000

// The ceiling on the whole gate, whatever is still outstanding.
//
// The font timeout only ever bounded the fonts. `hydrated` was left unbounded
// on the reasoning that it always resolves — which is true of a read that
// *fails*, and not true of one that never comes back. `hydrate()` awaits
// AsyncStorage, so a native read that hangs instead of rejecting never reaches
// its own catch, never sets `hydrated`, and holds the splash screen for good.
//
// No single dependency gets to be the exception. Past this deadline the app
// renders with whatever it has: an empty agent registry reads as a fresh
// install and lands on onboarding, which is recoverable and on screen. A
// splash screen is neither.
const STARTUP_DEADLINE_MS = 8_000

/**
 * What busts the persisted query cache.
 *
 * A release is the most likely reason a stored transcript no longer matches
 * the shape the app expects, so the version does the work and nobody has to
 * remember. `dev` when there is no manifest, which is Metro — where the schema
 * constant in `query-cache-policy` is the one to bump.
 */
const APP_VERSION = Constants.expoConfig?.version ?? 'dev'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // The host is a phone hop away over a tailnet; a stale-while-revalidate
      // window this short keeps lists fresh without hammering the socket's host.
      staleTime: 15_000,
      retry: 1
    }
  }
})

export default function RootLayout() {
  const [fontsLoaded, fontError] = useFonts({
    Outfit_500Medium,
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
    SpaceMono_400Regular,
    SpaceMono_700Bold
  })

  const hydrate = useAgents(state => state.hydrate)
  const hydrated = useAgents(state => state.hydrated)
  // Nullable here and only here: with no fixture agent, a fresh install has an
  // empty registry until onboarding runs.
  const agent = useSelectedAgentOrNull()
  const server = useSelectedServerOrNull()
  const agentCount = useAgents(state => state.agents.length)

  useEffect(() => {
    void hydrate()
  }, [hydrate])

  // Which project each agent was last on. Not part of the splash gate: until
  // it has been read home shows what it showed before projects, for the few
  // milliseconds that takes, and a read that never returns costs nothing else.
  const hydrateProjectSelection = useProjectSelection(state => state.hydrate)

  useEffect(() => {
    void hydrateProjectSelection()
  }, [hydrateProjectSelection])

  /**
   * Where you land when the registry empties.
   *
   * Removing the last server is the only way to reach an empty registry with a
   * stack already built, and the screens on it are all scoped to an agent that
   * no longer exists. `withAgent` keeps them from rendering into that state;
   * this is what gets you out of it. Popping to the root lands on home, whose
   * own gate carries on into onboarding — one navigation for the app rather
   * than one per screen that noticed.
   *
   * Gated on `hydrated` so a fresh launch, which is empty until AsyncStorage
   * answers, does not read as a removal.
   */
  useEffect(() => {
    if (!hydrated || agentCount > 0) return

    if (router.canDismiss()) router.dismissAll()
  }, [hydrated, agentCount])

  /**
   * Bring back what was on screen last time, then keep it up to date.
   *
   * Gated on rather than fired and forgotten, because the case this exists for
   * is a cold start that lands *straight* in a chat — a notification tap, a
   * deep link — and a restore that arrives after that screen has mounted has
   * already missed it. It carries its own timeout so the term always settles;
   * `STARTUP_DEADLINE_MS` stays the backstop rather than the mechanism.
   */
  const [cacheRestored, setCacheRestored] = useState(false)

  useEffect(() => {
    let stop: (() => void) | undefined

    void restoreQueryCache(queryClient, APP_VERSION).finally(() => {
      stop = startPersistingQueryCache(queryClient, APP_VERSION)
      setCacheRestored(true)
    })

    return () => stop?.()
  }, [])

  const [fontsTimedOut, setFontsTimedOut] = useState(false)
  const [deadlinePassed, setDeadlinePassed] = useState(false)

  useEffect(() => {
    const fonts = setTimeout(() => setFontsTimedOut(true), FONT_TIMEOUT_MS)
    const deadline = setTimeout(() => setDeadlinePassed(true), STARTUP_DEADLINE_MS)

    return () => {
      clearTimeout(fonts)
      clearTimeout(deadline)
    }
  }, [])

  // Settled, not loaded: a font that failed and a font that is still missing
  // after the timeout both count as answered.
  const fontsSettled = fontsLoaded || fontError !== null || fontsTimedOut
  // The deadline is an override, not another term: it opens the gate even when
  // something upstream never answered at all.
  const ready = (fontsSettled && hydrated && cacheRestored) || deadlinePassed

  // The navigator's own background sits behind every screen, so it has to track
  // the theme too; left light it showed as a white flash between screens.
  const isDark = useIsDarkMode()
  const stackBg = isDark ? NEUTRAL_DARK.bg : NEUTRAL_LIGHT.bg

  /**
   * Keep asking for a frame until the app is ready to be seen.
   *
   * Everything this gate waits on lands off a promise or a timer, and all of
   * them resolve while the app is idle behind a static splash screen. Nothing
   * is animating, so nothing is producing frames, and a React update with no
   * frame to commit into flips `ready` in state without ever reaching the
   * screen. The app then sits on the splash until something produces a frame —
   * which is why tapping the screen loaded it, and why it occasionally came up
   * on its own. Whether anything happened to request a frame was a race, and
   * mostly it lost.
   *
   * `requestAnimationFrame` does not wait for a frame; it *asks* for one. This
   * pumps it until the gate opens, which makes the commit land on the first
   * frame after it rather than the first touch. It cancels itself the moment
   * `ready` is true, so it costs a handful of frames at launch and nothing
   * after — and `STARTUP_DEADLINE_MS` guarantees `ready` arrives.
   */
  useEffect(() => {
    if (ready) return

    let frame = requestAnimationFrame(function pump() {
      frame = requestAnimationFrame(pump)
    })

    return () => cancelAnimationFrame(frame)
  }, [ready])

  // Tied to a real layout pass rather than fired from the effect alone: the
  // native splash is torn down on the UI thread, so handing it a commit that
  // has actually been laid out is what makes it go away. Best-effort — it
  // rejects when already hidden, and an unhandled rejection on the launch path
  // is a crash on the way in.
  const hideSplash = useCallback(() => {
    if (!ready) return

    void SplashScreen.hideAsync().catch(() => {})
  }, [ready])

  useEffect(() => {
    hideSplash()
  }, [hideSplash])

  useEffect(() => {
    if (fontError) console.warn('[fonts] failed to load, falling back to system fonts:', fontError)
  }, [fontError])

  // Says which dependency was still outstanding when the deadline fired, so the
  // next report of a slow start names a cause instead of a symptom.
  useEffect(() => {
    if (!deadlinePassed || (fontsSettled && hydrated)) return

    console.warn(
      `[startup] opened on the ${STARTUP_DEADLINE_MS}ms deadline — fonts settled: ${fontsSettled}, registry hydrated: ${hydrated}`
    )
  }, [deadlinePassed, fontsSettled, hydrated])

  // Painted before ThemeProvider mounts, so it reads the preference directly —
  // otherwise a dark-mode launch flashes a white screen behind the splash.
  if (!ready) return <View style={{ flex: 1, backgroundColor: isDark ? NEUTRAL_DARK.bg : NEUTRAL_LIGHT.bg }} />

  return (
    <SafeAreaProvider onLayout={hideSplash}>
      <QueryClientProvider client={queryClient}>
        {/* Accent follows the selected agent, so a glance says which one you are in. */}
        <ThemeProvider accent={agent?.accent}>
          <ConnectionProvider server={server} agent={agent}>
            <ThemedChrome />

            {/* The drawer is underneath and the Stack slides off it, so the two
                have to be siblings inside one shell rather than the drawer
                being mounted over the router. */}
            <SidebarShell sidebar={<AppSidebar />}>
              <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: stackBg } }}>
                <Stack.Screen name="index" />
                <Stack.Screen name="setup/welcome" />
                <Stack.Screen name="setup/connect" />
                <Stack.Screen name="setup/plugin" />
                <Stack.Screen name="sessions" />
                <Stack.Screen name="artifacts/index" />
                <Stack.Screen name="artifacts/[id]" />
                <Stack.Screen name="apps/[id]" options={{ gestureEnabled: false }} />
                <Stack.Screen name="settings" />
                <Stack.Screen name="chat/[id]" />
                <Stack.Screen name="logs" />
                <Stack.Screen name="tools" />
                <Stack.Screen name="model" />
                <Stack.Screen name="scheduled" />
                <Stack.Screen name="config" />
                <Stack.Screen name="notifications" />
                <Stack.Screen name="voice/[id]" />
                <Stack.Screen name="servers/new" options={{ presentation: 'modal' }} />
              </Stack>
            </SidebarShell>

            {/* Still above everything: a sheet is asked for from the page and
                answers over it. */}
            <AppSheet />
            <NotificationRouting />
          </ConnectionProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>
  )
}

/**
 * Status-bar styling, split out so it can read the resolved theme from inside
 * `ThemeProvider`. The icons are drawn by the OS, so they take a mode rather
 * than a colour — dark glyphs over a dark background is invisible chrome.
 */
function ThemedChrome() {
  const theme = useTheme()

  return <StatusBar style={theme.dark ? 'light' : 'dark'} />
}

/**
 * The sidebar's wiring. Screens own their own state; this one is app-wide, so
 * its container sits here with the providers it reads from.
 */
function AppSidebar() {
  const agent = useSelectedAgentOrNull()
  const backend = useBackend()
  const hide = useSidebar(state => state.hide)
  const pathname = usePathname()

  const sessions = useSessions(agent?.scope ?? '', backend)

  // The list is read here and never remounted, so nothing else would ever ask
  // it to refetch — see the hook for what did not show up as a result.
  useSessionListSync(agent?.scope ?? '', backend)

  // Null wherever there are no projects to draw, which is what leaves the
  // drawer exactly as it was without them (§7.21).
  const projects = useProjectsState(agent?.scope ?? '', backend)
  const current = useCurrentProject(agent?.id ?? '', projects.projects)
  const selectProject = useProjectSelection(state => state.select)
  const openSheet = useSheet(state => state.open)
  const showProjects = Boolean(agent) && projects.availability === 'available' && current !== null

  return (
    <Sidebar
      sessions={sessions.data ?? []}
      // Pending covers the switch as well as the first load: the backend is
      // withheld until it matches the selected agent, and the drawer's Recent
      // list should say so rather than read as an agent with no history.
      loading={sessions.isPending}
      activePath={pathname}
      paired={Boolean(agent)}
      supportsArtifacts={backend?.capabilities.artifacts.store === true}
      supportsScheduled={backend?.capabilities.extras.cron === true}
      projects={
        showProjects && agent
          ? {
              items: projects.projects,
              currentId: current?.id ?? null,
              onSelect: id => {
                selectProject(agent.id, id)
                // Home is the current project, so selecting one is going there.
                router.navigate('/')
              },
              onCreate: () => openSheet({ kind: 'new-project' })
            }
          : null
      }
      onOpenSession={id => router.push(`/chat/${id}`)}
      // `navigate` returns to a top-level destination already on the stack
      // instead of stacking a second copy of it behind the drawer.
      onNavigate={path => router.navigate(path as never)}
      onDismiss={hide}
    />
  )
}

/**
 * Notification taps, mounted for the life of the app.
 *
 * A component rather than a call in `RootLayout` so it sits inside the agent
 * providers: routing a tap can re-scope the app, and doing that above the
 * provider would change the agent under a tree that is not listening.
 */
function NotificationRouting() {
  const agent = useSelectedAgentOrNull()
  const backend = useBackend()
  const pathname = usePathname()

  // Which chat is in front of the user, so the presentation handler can skip
  // the one banner that is redundant — a notification about the very session
  // already on screen. Everything else is presented, including a push for
  // another session while this one is open. Read from the route rather than
  // held by the chat screen: this component outlives every screen, and a
  // session id that was never cleared on unmount would silence that chat for
  // the rest of the launch.
  //
  // Home is a chat too, when the current project has a conversation (§7.21):
  // the path says nothing about which, so that one is read from the project.
  const projects = useProjectsState(agent?.scope ?? '', backend)
  const project = useCurrentProject(agent?.id ?? '', projects.projects)
  const homeSession = projects.availability === 'available' ? (project?.sessionId ?? null) : null

  useEffect(() => {
    setVisibleSession(visibleSessionFromPath(pathname) ?? (pathname === '/' ? homeSession : null))
  }, [pathname, homeSession])

  // Route notification taps to the right session
  useNotificationRouting()
  
  // Listen for agent events and show local notifications when app is backgrounded
  useNotificationTap(backend, agent)

  return null
}
