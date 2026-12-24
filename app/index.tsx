import { LinearGradient } from 'expo-linear-gradient'
import { useQuery } from '@tanstack/react-query'
import { Redirect, router, useFocusEffect } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'

import { useBackend, useConnectionState } from '@/state/ConnectionProvider'
import { useSelectedAgent, useSelectedAgentOrNull } from '@/state/agents'
import type { PickedImage } from '@/platform/image-attachments'
import { projectArtifactsQuery, projectArtifactsRoute, supportsArtifacts, useArtifacts } from '@/state/artifacts'
import { useChatInbox } from '@/state/chat-inbox'
import { useCurrentProject, useProjectActions, useProjectsState } from '@/state/projects'
import { useCreateSession } from '@/state/queries'
import { useSheet } from '@/state/sheet'
import { useSidebar } from '@/state/sidebar'
import { ArtifactsButton } from '@/ui/components/ArtifactsButton'
import { ChatView } from '@/ui/components/ChatView'
import { Composer } from '@/ui/components/Composer'
import { AgentGlyph } from '@/ui/components/Icon'
import { IconButton } from '@/ui/components/IconButton'
import { ScreenHeader, useHeaderInset } from '@/ui/components/ScreenHeader'
import { Text } from '@/ui/components/Text'
import { KeyboardInset } from '@/ui/keyboard'
import { useGradient, useTheme } from '@/ui/ThemeProvider'

/**
 * Home — the current project's conversation (§7.21), or a new session (§7.18).
 *
 * Which of the two is the host's to decide. Where the agent keeps projects,
 * home is the selected project: its conversation if it has one, and the empty
 * state below if nothing has been said in it yet. Everywhere else — a backend
 * without projects, a host without the plugin, a list that has not been read —
 * it is the new-session screen it always was, unchanged.
 *
 * The session is created by the **first message**, not by arriving here. Opening
 * the app is not intent to start anything, and a session created on launch is a
 * session you then have to clean up on the host.
 *
 * Once created, the message is handed to chat rather than sent from here (see
 * `chat-inbox`): chat owns the one send path, so the first message gets the same
 * optimistic bubble and offline outbox as every message after it.
 */
export default function HomeScreen() {
  const theme = useTheme()
  const headerInset = useHeaderInset()
  const gradient = useGradient()
  // Home is the gate: with no agents there is nothing to message, and every
  // other screen assumes one exists. Hooks all run first — an early return
  // above them would change the hook order between renders.
  const maybeAgent = useSelectedAgentOrNull()
  const agent = useSelectedAgent()
  const backend = useBackend()
  const state = useConnectionState()
  const openSidebar = useSidebar(store => store.show)
  const submitMessage = useChatInbox(inbox => inbox.submit)

  const createSession = useCreateSession(maybeAgent?.id ?? '', backend)
  const openSheet = useSheet(store => store.open)

  /**
   * The model the session will be *born* on.
   *
   * Null until you pick one, and the chip then falls back to whatever the host
   * reports as its default — so it always names the model the next message
   * will actually run on rather than going blank until you choose.
   */
  const [model, setModel] = useState<string | null>(null)

  /**
   * The agent's own default, straight from the host.
   *
   * Asked for rather than inferred from the model list's `selected` flag: this
   * agent reaches its model through a proxy, so the id it runs on
   * (`openrouter/qwen/qwen3.8-27b`) is not one of the rows any provider group
   * offers, and nothing would ever have been ticked to read it off.
   */
  const agentModel = useQuery({
    queryKey: ['agent', maybeAgent?.id ?? '', 'model'] as const,
    enabled: Boolean(backend) && (backend?.capabilities.settings.model ?? false),
    queryFn: () => backend!.getModel()
  })

  const chosen = model ?? agentModel.data ?? null

  // Null is "no projects here", for whichever reason, and everything below
  // then does what it did before there were any.
  const scope = maybeAgent?.scope ?? ''
  const projects = useProjectsState(scope, backend)
  const current = useCurrentProject(maybeAgent?.id ?? '', projects.projects)
  const project = projects.availability === 'available' ? current : null
  const { update: updateProject } = useProjectActions(scope, backend)
  const artifactsQuery = project ? projectArtifactsQuery(project) : null
  // Asked for even with nothing to ask, as a hook must be; a null backend is
  // how the query is told to stay idle.
  const projectArtifacts = useArtifacts(scope, artifactsQuery ? backend : null, artifactsQuery ?? {})
  const changeProject = updateProject.mutate

  /**
   * Whether home is the screen in front of you.
   *
   * Home never leaves the stack, so its conversation is still mounted under a
   * `/chat/[id]` opened from History — possibly on the same session. Only the
   * copy on screen may take a message handed over through the inbox.
   */
  const [focused, setFocused] = useState(true)

  useFocusEffect(
    useCallback(() => {
      setFocused(true)

      return () => setFocused(false)
    }, [])
  )

  /**
   * Sessions this screen created, which are never reported missing.
   *
   * A session is not on the host's disk until its first turn lands, so for a
   * moment a new one looks exactly like one that was deleted. The backend
   * only says `missing` when it is sure, and this is the second lock on the
   * same door: letting go of a conversation you have just started is the one
   * mistake here that would cost something.
   */
  const createdHere = useRef(new Set<string>())

  const projectId = project?.id
  const projectSession = project?.sessionId ?? null

  // The stored session is gone from the host — deleted from the desktop, say.
  // The project lets go of it and home falls back to the empty state, rather
  // than sitting on a conversation that will never load.
  const forgetSession = useCallback(() => {
    if (!projectId || !projectSession || createdHere.current.has(projectSession)) return

    changeProject({ id: projectId, patch: { sessionId: null } })
  }, [projectId, projectSession, changeProject])

  if (!maybeAgent) return <Redirect href={'/setup/welcome' as never} />

  const openProject = () => {
    if (project) openSheet({ kind: 'project', projectId: project.id })
  }

  // What the project has produced sits beside its options, one tap from the
  // conversation, on a host that keeps artifacts. The count is the project's,
  // not the conversation's: starting fresh does not empty it.
  const artifactsRoute = project && supportsArtifacts(backend) ? projectArtifactsRoute(project) : null

  const projectButton = (
    <View style={styles.headerActions}>
      {artifactsRoute ? (
        <ArtifactsButton count={projectArtifacts.data?.total ?? 0} of="this project" edge="none" onPress={() => router.push(artifactsRoute as never)} />
      ) : null}
      <IconButton name="ellipsis" accessibilityLabel="Project options" edge="right" outlined onPress={openProject} />
    </View>
  )

  if (project?.sessionId) {
    return (
      <ChatView
        // One mount per conversation: a fresh start, another project or
        // another agent is a different transcript, not this one updated.
        key={`${maybeAgent.id}:${project.sessionId}`}
        sessionId={project.sessionId}
        title={project.name}
        headerRight={projectButton}
        {...(artifactsRoute ? { headerSideWidth: HEADER_ACTIONS_WIDTH } : {})}
        takesInbox={focused}
        onMissing={forgetSession}
      />
    )
  }

  const busy = createSession.isPending || updateProject.isPending
  const failure = createSession.error ?? updateProject.error

  /**
   * Create the session and, in a project, make it the project's.
   *
   * `landed` says whether home is now showing it. It is not when the project
   * could not be pointed at it — the session exists all the same, so the
   * caller opens it the way a session outside a project is opened, and the
   * message that created it is not lost.
   */
  const begin = (then: (id: string, landed: boolean) => void) => {
    if (busy) return

    // The project as of the tap; the one selected when the host answers may
    // be another.
    const target = project

    createSession.mutate(model ?? undefined, {
      onSuccess: id => {
        if (!target) {
          then(id, false)

          return
        }

        createdHere.current.add(id)
        changeProject(
          { id: target.id, patch: { sessionId: id } },
          { onSuccess: () => then(id, true), onError: () => then(id, false) }
        )
      }
    })
  }

  const start = (text: string, images: PickedImage[] = []) => {
    begin((id, landed) => {
      // Addressed to the session just created, so no other chat screen can
      // take it — the message is handed over before its screen exists, and
      // an unaddressed one went to whichever chat was already mounted and
      // loaded (see `chat-inbox`).
      submitMessage(id, text, { images })

      // In a project there is nowhere to go: home has just become this
      // conversation, and its chat takes the message from the inbox.
      if (landed) return

      // Pushed, not replaced. Home is the stack's root and the drawer
      // returns to it with `navigate` (§7.17), which can only *return* to a
      // screen that is still on the stack: replacing home took it off, so
      // "New session" pushed a second copy of home on top of the session it
      // had just started, leaving that chat mounted underneath.
      router.push(`/chat/${id}`)
    })
  }

  /**
   * Talking from home creates the session first.
   *
   * Voice records *into* a session — it transcribes and hands the text to
   * chat's send path through the inbox — so there has to be one before the
   * screen opens. That is the same order home already uses for a typed first
   * message; only the screen it lands on differs.
   */
  const talk = () => begin(id => router.push(`/voice/${id}`))

  return (
    <View style={[styles.screen, { backgroundColor: theme.color.bg }]}>
      <ScreenHeader
        title={project ? project.name : 'New session'}
        onMenu={openSidebar}
        {...(project ? { right: projectButton } : {})}
        {...(artifactsRoute ? { sideWidth: HEADER_ACTIONS_WIDTH } : {})}
      />

      <KeyboardInset style={styles.flex}>
        <View style={[styles.body, { paddingTop: headerInset }]}>
          <View style={styles.empty}>
            <LinearGradient
              colors={gradient.colors}
              start={gradient.start}
              end={gradient.end}
              style={styles.ring}
            >
              <AgentGlyph name={agent.icon} size={34} color={theme.color.onAccent} />
            </LinearGradient>
            <Text variant="sheetTitle">{`Message ${agent.displayName}`}</Text>
            <Text variant="secondary" style={styles.emptyBody}>
              {project
                ? `The conversation starts when you send, and is kept under ${project.name}. Earlier ones are in History.`
                : 'The session starts when you send. It then appears in the sidebar and on Sessions.'}
            </Text>

            {failure ? (
              <Text variant="secondary" color={theme.color.error700} style={styles.emptyBody}>
                {String((failure as Error).message)}
              </Text>
            ) : null}
          </View>
        </View>

        <Composer
          streaming={false}
          offline={state !== 'open'}
          queued={0}
          onSend={start}
          onStop={() => undefined}
          canAttach={backend?.capabilities.media.images ?? false}
          {...(backend?.capabilities.media.audioIn ? { onVoice: talk } : {})}
          model={chosen}
          {...(backend?.capabilities.settings.model
            ? {
                onPressModel: () =>
                  openSheet({
                    kind: 'model',
                    // No session to re-point — the pick rides on the one this
                    // screen is about to create.
                    sessionId: null,
                    currentModel: chosen,
                    onPick: setModel
                  })
              }
            : {})}
        />
      </KeyboardInset>

    </View>
  )
}

/** Two 44px actions and the gap between them, less the trailing one's overhang. */
const HEADER_ACTIONS_WIDTH = 88

const styles = StyleSheet.create({
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  screen: { flex: 1 },
  flex: { flex: 1 },
  body: { flex: 1, paddingHorizontal: 16, paddingTop: 14, gap: 13 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8, paddingBottom: 40 },
  ring: {
    width: 68,
    height: 68,
    borderRadius: 34,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4
  },
  emptyBody: { textAlign: 'center', maxWidth: 280 }
})
