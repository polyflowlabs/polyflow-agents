import { FlashList, type FlashListRef } from '@shopify/flash-list'
import { router } from 'expo-router'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from 'react-native'
import { ActivityIndicator, Keyboard, Platform, StyleSheet, View } from 'react-native'

import type { HandoffDecision, SessionId } from '@/domain'
import { useBackend, useConnectionState } from '@/state/ConnectionProvider'
import { useSelectedAgent, useSelectedServer } from '@/state/agents'
import { useArtifacts } from '@/state/artifacts'
import { useHandoff } from '@/state/handoff'
import { useSheet } from '@/state/sheet'
import { useSidebar } from '@/state/sidebar'
import { useSessionStream } from '@/state/session-stream'
import { useIsStreaming } from '@/state/stream-tail'
import { useChatInbox } from '@/state/chat-inbox'
import { useSpokenReply } from '@/state/use-spoken-reply'
import { ApprovalCard, ApprovalNudge } from '@/ui/components/ApprovalCard'
import { CloudAppCards } from '@/ui/components/CloudAppCards'
import { HandoffCard } from '@/ui/components/HandoffCard'
import { ArtifactCards } from '@/ui/components/ArtifactCards'
import { ClarifyCard } from '@/ui/components/ClarifyCard'
import { Composer } from '@/ui/components/Composer'
import { IconButton } from '@/ui/components/IconButton'
import { PendingTurnRow } from '@/ui/components/PendingTurnRow'
import { ScreenHeader, useHeaderInset } from '@/ui/components/ScreenHeader'
import { ScrollToBottomButton } from '@/ui/components/ScrollToBottomButton'
import { StreamingTail } from '@/ui/components/StreamingTail'
import { Text } from '@/ui/components/Text'
import { ScheduledJobCards, ScheduledJobProvider } from '@/ui/components/ScheduledJobCards'
import { TranscriptEntryView } from '@/ui/components/TranscriptEntryView'
import { WorkSection } from '@/ui/components/WorkSection'
import { ARTIFACT_TOOLS } from '@/ui/artifacts'
import {
  groupTranscript,
  type TranscriptRow,
  withArtifactRows,
  withCloudAppRows,
  withScheduledJobRows
} from '@/ui/transcript-rows'
import { KeyboardInset } from '@/ui/keyboard'
import { useTheme } from '@/ui/ThemeProvider'

/**
 * Chat (§7.2) — the screen that earns the app.
 *
 * The transcript is a FlashList of settled, memoised entries with the streaming
 * tail as its footer. Tokens land in the tail's own store, so a delta repaints
 * one bubble rather than the list (§7.3).
 *
 * The agent pill is shown here as a read-only indicator — you can't switch
 * agents mid-chat because the session id is scoped to one agent (§5.2).
 *
 * A component rather than a route because two places show a conversation:
 * `/chat/[id]`, for a session opened from History or a notification, and home,
 * for the current project's (§7.21). There is one of everything below — one
 * send path, one follow rule — and the caller only says which session.
 *
 * **One session for the life of a mount.** The state in here — where the
 * transcript is parked, which sections are open — belongs to a conversation,
 * so a caller whose session can change gives this a `key` that changes with it.
 */
export function ChatView({
  sessionId: id,
  stale = false,
  title,
  headerRight,
  takesInbox = true,
  onMissing
}: {
  sessionId: SessionId
  /**
   * The agent moved on under this session (see `useAgentScopedRoute`), so
   * nothing more is read for it. Only a route can go stale that way; home
   * shows whichever project the selected agent is on.
   */
  stale?: boolean
  /** Absent on the route, where the session's name is what you tapped to get here. */
  title?: string
  /** In place of the artifacts button. */
  headerRight?: ReactNode
  /**
   * Whether a message handed over through `chat-inbox` is this view's to send.
   *
   * Home's conversation stays mounted under everything, including a
   * `/chat/[id]` opened on the very same session — and the copy on screen is
   * the one that should send, so its bubble appears where you are looking.
   */
  takesInbox?: boolean
  /**
   * The host has no session by this id (`SessionTranscript.missing`). The
   * route has nothing better to do than show the empty transcript; a project
   * lets go of the conversation.
   */
  onMissing?: () => void
}) {
  const theme = useTheme()
  // The approval sentence names the *host* the command would run on (§7.6),
  // which is the server's rather than the agent's — several agents share one.
  const server = useSelectedServer()
  const agent = useSelectedAgent()
  const backend = useBackend()
  const state = useConnectionState()
  const openSidebar = useSidebar(store => store.show)
  const openSheet = useSheet(store => store.open)
  const headerInset = useHeaderInset()
  const listRef = useRef<FlashListRef<TranscriptRow>>(null)

  // A stale view hands the stream nothing rather than the new agent's
  // backend — which would fetch a stranger's session, or more likely a 404
  // over a transcript that was fine.
  const stream = useSessionStream(stale ? null : backend, agent.scope ?? '', id, state)
  const streaming = useIsStreaming(stream.tail)
  // The composer offers Stop for the whole turn, not just while tokens land: a
  // tool can run for minutes with nothing streaming, and that is precisely when
  // someone reaches for cancel.
  const running = streaming || stream.turnActive

  // A task waiting to leave for the cloud agent (§7.22). The host's tool call
  // is blocked on it, so the turn is running for as long as one can exist.
  const handoff = useHandoff(agent.scope ?? '', stale ? null : backend, id, running)
  const handoffRequest = handoff.request
  const respondToHandoff = handoff.respond.mutate
  const answerHandoff = useCallback(
    (decision: HandoffDecision) => {
      if (handoffRequest) respondToHandoff({ request: handoffRequest, decision })
    },
    [handoffRequest, respondToHandoff]
  )

  /**
   * The transcript's two states (§7.3).
   *
   * *Following* is the resting state: the view is parked at the end and stays
   * there, so a reply arriving while you watch pushes the view down as it lands
   * and the newest line is always the one on screen.
   *
   * *Manual* is what dragging away from the end buys you — nothing may move the
   * view again until you ask for it back. Arrivals still land, silently, below
   * the fold.
   *
   * A ref, because the decision is read inside scroll and layout callbacks that
   * run every frame; mirrored to state, because the button that hands following
   * back renders off it and only the crossing may cost a render.
   */
  const following = useRef(true)
  const [manual, setManual] = useState(false)

  const setFollowing = useCallback((next: boolean) => {
    following.current = next
    setManual(current => (current === !next ? current : !next))
  }, [])

  /**
   * Whether a finger is on the transcript.
   *
   * Only a drag may break the follow. Pinning the end is itself a scroll, and
   * it reports a frame or two of not being at the end yet — read as a
   * departure, a streaming reply would drop itself into manual on its own first
   * token.
   *
   * Cleared when the finger lifts rather than when momentum settles: the frames
   * that decide have already been read by then, and a flick that coasts back to
   * the end should be allowed to resume following.
   */
  const dragging = useRef(false)

  /**
   * The composer's laid-out height, as clearance for the transcript.
   *
   * The bar floats over the bottom of the list, so the content's own bottom
   * padding is the measured bar height: `scrollToEnd` then parks the last
   * entry on the top edge of the pill instead of under it. The bar grows with
   * the staged-image strip and the queued notice, and its bottom padding
   * hands over to the keyboard while it animates, so it is measured rather
   * than computed; the equality check keeps re-renders to real changes.
   *
   * `overlayHeight` is the bar *plus* the approval nudge that may sit on its
   * top edge — the clearance the scroll-to-bottom button needs, since it
   * shows only in manual mode, which is exactly when the nudge can too.
   */
  const [composerHeight, setComposerHeight] = useState(0)
  const [overlayHeight, setOverlayHeight] = useState(0)

  const onComposerLayout = useCallback((event: LayoutChangeEvent) => {
    const height = event.nativeEvent.layout.height
    setComposerHeight(current => (current === height ? current : height))
  }, [])

  const onOverlayLayout = useCallback((event: LayoutChangeEvent) => {
    const height = event.nativeEvent.layout.height
    setOverlayHeight(current => (current === height ? current : height))
  }, [])

  /**
   * Whether the transcript has found its position yet.
   *
   * A list of markdown, tool cards and thinking blocks has no knowable height
   * until it is measured, and measuring happens over several frames after the
   * rows mount — each one nudging everything below it. Watching that settle is
   * the jumping on opening a chat. It is hidden rather than fixed, because
   * there is nothing to fix: the passes are how the heights become known. The
   * list is laid out, scrolled to the end and only then shown.
   */
  const [placed, setPlaced] = useState(false)

  /**
   * Pinning the end while following.
   *
   * Fires on every token, so the scroll is unanimated: an animation restarted
   * each frame never arrives anywhere, and the distance being covered here is a
   * line of text.
   *
   * Gated on `!dragging.current` too, not just `following.current`: a token
   * lands roughly every 60ms while streaming (§7.3's flush interval), and
   * `following` only flips false once an `onScroll` event reports the drag has
   * carried you away from the end. A finger-down that has not yet moved far
   * enough to fire that event was getting re-pinned to the bottom by the next
   * token before it had the chance — the trap where scrolling up "not fast
   * enough" just snapped you back. A live touch is unambiguous intent to read
   * where you are, so it holds the pin off regardless of what `following` still
   * says.
   */
  const onContentSizeChange = useCallback(() => {
    if (following.current && !dragging.current) listRef.current?.scrollToEnd({ animated: false })
  }, [])

  const onScrollBeginDrag = useCallback(() => {
    dragging.current = true
  }, [])

  const onScrollEndDrag = useCallback(() => {
    dragging.current = false
  }, [])

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
      const atEnd = contentSize.height - (contentOffset.y + layoutMeasurement.height) < 80

      // Parked at the end *is* following: there is nothing below to have
      // scrolled away from, and staying manual there would hide the button that
      // hands following back while arrivals quietly piled up off screen.
      if (atEnd) setFollowing(true)
      else if (dragging.current) setFollowing(false)
    },
    [setFollowing]
  )

  /** Back to the end, and back to following it. The button, and the nudge. */
  const follow = useCallback(() => {
    setFollowing(true)
    listRef.current?.scrollToEnd({ animated: true })
  }, [setFollowing])

  // The keyboard coming up shrinks the list by its height, which slides the
  // newest message up behind it. Following it keeps the last thing said in view
  // — animated, so it rises alongside the keyboard rather than after it. The
  // second pass corrects for the frame still shrinking under the first.
  useEffect(() => {
    const keepEnd = () => {
      if (following.current) listRef.current?.scrollToEnd({ animated: true })
    }

    const willShow = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow', keepEnd)
    const didShow = Keyboard.addListener('keyboardDidShow', keepEnd)

    return () => {
      willShow.remove()
      didShow.remove()
    }
  }, [])

  // An approval should be on screen, not appended below the fold. Keyed by id so
  // being asked a second time scrolls again.
  const approvalId = stream.approval?.id ?? stream.clarify?.id ?? handoffRequest?.id
  // One restored from the transcript is the reason this screen was opened at
  // all — you tapped a notification about it — so it scrolls whether or not you
  // were parked at the tail. A live one only follows the tail if you are
  // already there, and the bar above the composer covers the rest.
  const restoredApprovalId = stream.transcript?.pendingApproval?.id ?? stream.transcript?.pendingClarify?.id

  useEffect(() => {
    if (!approvalId || stream.loading || !placed) return
    if (approvalId !== restoredApprovalId && !following.current) return

    // The turn is halted on an answer from you, so it outranks reading position
    // — and having been carried to the end, the view follows it again.
    setFollowing(true)

    // The footer holding the card is only measured a frame after mount, so an
    // immediate scrollToEnd lands short of it. One frame is enough.
    const timer = setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 50)

    return () => clearTimeout(timer)
  }, [approvalId, restoredApprovalId, stream.loading, placed, setFollowing])

  const pendingMessage = useChatInbox(inbox => inbox.pending)
  const takeMessage = useChatInbox(inbox => inbox.take)
  const streamLoading = stream.loading
  const streamSend = stream.send
  const streamCancel = stream.cancel

  // A dictated message asks for its answer to be read aloud. Where the
  // message lands in the transcript is where its answer starts.
  const spokenReply = useSpokenReply(stale ? null : backend, stream.entries, running)
  const entryCount = useRef(stream.entries.length)
  entryCount.current = stream.entries.length
  const armSpokenReply = spokenReply.arm
  const silenceSpokenReply = spokenReply.silence

  // Anything typed, a stopped turn, or opening voice again moves past the
  // reply that was going to be read; it is not read over the new thing.
  const sendTyped = useCallback(
    (text: string, images?: Parameters<typeof streamSend>[1]) => {
      silenceSpokenReply()
      streamSend(text, images)
    },
    [silenceSpokenReply, streamSend]
  )
  const stopTurn = useCallback(() => {
    silenceSpokenReply()
    streamCancel()
  }, [silenceSpokenReply, streamCancel])

  // A dictated message, or the first message of a session started from home,
  // goes out through chat's own send path rather than the producing screen's, so
  // it gets the optimistic bubble and the offline outbox like anything typed.
  //
  // Only the message addressed to *this* session: more than one chat screen is
  // routinely mounted, and an unaddressed message went to whichever of them was
  // loaded first rather than to the session it was written for (see
  // `chat-inbox`).
  //
  // Not until the transcript has loaded: the load overwrites `entries`, so a
  // send that beats it in would have its own bubble wiped off the screen.
  //
  // And only while this view is the one to send it (`takesInbox`).
  useEffect(() => {
    if (!takesInbox || pendingMessage?.sessionId !== id || streamLoading) return

    const handed = takeMessage(id)

    if (!handed) return

    if (handed.speakReply) armSpokenReply(entryCount.current)
    else silenceSpokenReply()

    streamSend(handed.text, handed.images)
  }, [takesInbox, pendingMessage, takeMessage, streamLoading, streamSend, armSpokenReply, silenceSpokenReply, id])

  /**
   * Ask once more, with the socket up, about a conversation that came back empty.
   *
   * Only for a caller that wants to know a session is gone, and only because
   * of when the first load usually runs: on a cold start it beats the socket,
   * and without one the host cannot be asked to resume the session — which is
   * the one answer that tells "deleted" from "nothing said yet". An empty
   * transcript that was read while disconnected is therefore read again, once,
   * when the connection opens. Never with a message on its way in: the load
   * replaces the rows, and that is the bubble it would replace.
   */
  const reload = stream.reload
  const askedWhileOpen = useRef(false)
  const hasEntries = stream.entries.length > 0
  const inboxHasOurs = pendingMessage?.sessionId === id

  useEffect(() => {
    if (!onMissing || stale || askedWhileOpen.current) return
    if (state !== 'open' || streamLoading || hasEntries || inboxHasOurs || running) return

    askedWhileOpen.current = true
    reload()
  }, [onMissing, stale, state, streamLoading, hasEntries, inboxHasOurs, running, reload])

  // Reported once, and from an effect: the caller's answer is a write to the
  // host, which has no business happening during a render.
  const missing = !stale && stream.transcript?.missing === true
  const reportedMissing = useRef(false)

  useEffect(() => {
    if (!missing || reportedMissing.current) return

    reportedMissing.current = true
    onMissing?.()
  }, [missing, onMissing])

  /**
   * What this conversation produced, slotted into the transcript as cards.
   *
   * Read from the artifact store rather than inferred from tool cards: a tool
   * card says `write_file` ran, the store says what exists now and where to
   * open it. Re-read when a producing tool settles and again when the turn
   * ends — the host copies the file on a thread just after the tool returns,
   * so the first read can land a beat early and the second is the backstop.
   */
  const scope = agent.scope ?? ''
  const artifacts = useArtifacts(scope, stale ? null : backend, { sessionId: id })
  const producedSettled = useMemo(
    () => stream.entries.filter(entry => entry.kind === 'tool' && entry.call.status === 'ok' && ARTIFACT_TOOLS.has(entry.call.name)).length,
    [stream.entries]
  )
  const refetchArtifacts = artifacts.refetch
  const artifactsSeen = useRef({ produced: producedSettled, active: stream.turnActive })

  useEffect(() => {
    const seen = artifactsSeen.current
    const producedMore = producedSettled > seen.produced
    const turnEnded = seen.active && !stream.turnActive

    artifactsSeen.current = { produced: producedSettled, active: stream.turnActive }

    if (producedMore || turnEnded) void refetchArtifacts()
  }, [producedSettled, stream.turnActive, refetchArtifacts])

  /**
   * Whether anything else is already reporting the turn.
   *
   * The pending row fills the gap before content; once the tail streams, or a
   * tool card is running under the work header, it would be a second live
   * indicator for one turn. A message the host queued or folded into the
   * running turn is different — that is news about *this* message, and the
   * other turn's activity says nothing about it.
   */
  const lastEntry = stream.entries[stream.entries.length - 1]
  const workReporting =
    streaming || (lastEntry?.kind === 'tool' && (lastEntry.call.status === 'running' || lastEntry.call.status === 'pending'))
  const pendingRow =
    stream.pending && (stream.pending.phase === 'queued' || stream.pending.phase === 'redirected' || !workReporting)
      ? stream.pending
      : null

  const baseRows = useMemo(() => groupTranscript(stream.entries), [stream.entries])
  const rows = useMemo(
    () => withCloudAppRows(withScheduledJobRows(withArtifactRows(baseRows, artifacts.data?.artifacts ?? []))),
    [baseRows, artifacts.data]
  )
  const artifactCount = artifacts.data?.total ?? 0

  /**
   * Which working-out sections are open, by row id.
   *
   * Held here rather than in the section: FlashList recycles cells, so state
   * kept inside one belongs to whichever row last used that view.
   */
  const [openWork, setOpenWork] = useState<ReadonlySet<string>>(() => new Set())

  const toggleWork = useCallback((rowId: string) => {
    setOpenWork(open => {
      const next = new Set(open)

      if (!next.delete(rowId)) next.add(rowId)

      return next
    })
  }, [])

  // Only the last row can be the one the agent is still inside, and only it is
  // handed the tail — so a token flush repaints that header alone. Read off
  // the rows *before* artifacts are slotted in: a card that lands after the
  // work section is not a place the agent can be.
  const liveRowId = baseRows[baseRows.length - 1]?.id

  const renderItem = useCallback(
    ({ item }: { item: TranscriptRow }) => (
      <View style={styles.entry}>
        {item.kind === 'work' ? (
          <WorkSection
            entries={item.entries}
            open={openWork.has(item.id)}
            onToggle={() => toggleWork(item.id)}
            {...(item.id === liveRowId ? { tail: stream.tail } : {})}
          />
        ) : item.kind === 'artifacts' ? (
          <ArtifactCards artifacts={item.artifacts} />
        ) : item.kind === 'scheduled' ? (
          <ScheduledJobCards refs={item.refs} />
        ) : item.kind === 'cloud-apps' ? (
          <CloudAppCards apps={item.apps} />
        ) : (
          <TranscriptEntryView entry={item.entry} />
        )}
      </View>
    ),
    [openWork, toggleWork, liveRowId, stream.tail]
  )

  return (
    <ScheduledJobProvider>
      <View style={[styles.screen, { backgroundColor: theme.color.bg }]}>
        <ScreenHeader
          // No title on the route: the session's name is what you tapped to
          // get here, and the transcript under it says what it is. Home
          // passes its project's. The subtitle is silent on a healthy
          // connection for the same reason — it exists to report trouble, not
          // to fill the row.
          {...(title ? { title } : {})}
          onMenu={openSidebar}
          subtitle={
            state === 'open' ? null : (
              <Text variant="monoSmall" color={theme.color.warning700}>
                {stream.approval || stream.clarify || handoffRequest ? 'blocked on you' : 'reconnecting…'}
              </Text>
            )
          }
          right={
            // What this conversation produced, one tap away. Only on a host
            // that keeps artifacts; the placeholder stays otherwise so the
            // row's shape does not change with the host.
            headerRight !== undefined ? (
              headerRight
            ) : backend?.capabilities.artifacts.store ? (
              <View>
                <IconButton
                  name="box-archive"
                  accessibilityLabel={artifactCount ? `${artifactCount} artifacts from this session` : 'Artifacts from this session'}
                  edge="right"
                  outlined
                  onPress={() => router.push({ pathname: '/artifacts', params: { session: id } } as never)}
                />
                {/* The count, so the button says whether there is anything
                    behind it before you tap. Absent at zero rather than "0":
                    an empty badge is noise on every chat that made nothing. */}
                {artifactCount > 0 ? (
                  <View pointerEvents="none" style={[styles.badge, { backgroundColor: theme.color.secondary, borderColor: theme.color.bg }]}>
                    <Text variant="tabLabel" color={theme.color.onAccent}>
                      {artifactCount > 99 ? '99+' : String(artifactCount)}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : (
              <IconButton name="ellipsis" accessibilityLabel="Session options" edge="right" outlined />
            )
          }
        />

        <KeyboardInset style={styles.flex}>
          {stream.loading ? (
            <ActivityIndicator color={theme.color.secondary} style={styles.loading} />
          ) : (
            // The stage fills the inset's content box — the area above the
            // keyboard while it animates — so the absolutely positioned
            // children below it (scroll button, composer overlay) anchor to
            // the keyboard's top edge, not the screen's bottom: a child of
            // the padding box it would be would park itself under the
            // keyboard.
            <View style={styles.stage}>
              {/* Full height: the composer is no longer a flex sibling below
                  it. The entries flow behind the bar, and the content's
                  bottom padding — the bar's measured height — is what keeps
                  the last one clear of the pill. */}
              <FlashList
                ref={listRef}
                data={rows}
                keyExtractor={row => row.id}
                renderItem={renderItem}
                // Two shapes in one list; without this FlashList recycles a
                // section's view into a message's and back on every scroll.
                getItemType={row => row.kind}
                // Always flexed so it fills the stage from first mount; only
                // opacity is gated on `placed` (hidden until onLoad +
                // scrollToEnd land it). A non-flexed list before placed would
                // measure the wrong viewport and break the first bottom
                // placement. (Both are single registered style refs — never
                // spread StyleSheet entries, they are numeric registry IDs,
                // and `{...aNumericId}` is `{}`.)
                style={placed ? styles.flex : styles.unplaced}
                contentContainerStyle={[styles.list, { paddingTop: headerInset, paddingBottom: composerHeight }]}
                // Only when there is something to say. An always-mounted header
                // that grows and shrinks with the connection is a height change at
                // the top of the list, which every scroll position below it then
                // has to absorb — that is the flicker.
                ListHeaderComponent={
                  stream.loadError ? (
                    <View style={styles.header}>
                      <Text variant="secondary" color={theme.color.error700}>
                        {stream.loadError}
                      </Text>
                    </View>
                  ) : undefined
                }
                ListFooterComponent={
                  <View style={styles.entry}>
                    <StreamingTail tail={stream.tail} />

                    {/* Between sending and the first token — the gap that used
                        to look like nothing happening. */}
                    <PendingTurnRow pending={pendingRow} />

                    {/* In the transcript, not over it: the turn is halted, but only
                        this session's, so nothing else needs to be blocked (§7.6). */}
                    {stream.approval ? (
                      <View style={styles.approval}>
                        <ApprovalCard
                          request={stream.approval}
                          hostName={server.host}
                          onRespond={stream.respondToApproval}
                        />
                      </View>
                    ) : null}

                    {/* Nothing has left for the cloud agent while this is up
                        (§7.22): the text on it is all that would. */}
                    {handoffRequest ? (
                      <View style={styles.approval}>
                        <HandoffCard
                          key={handoffRequest.id}
                          request={handoffRequest}
                          hostName={server.host}
                          busy={handoff.respond.isPending}
                          error={handoff.respond.error ? handoff.respond.error.message : null}
                          onRespond={answerHandoff}
                        />
                      </View>
                    ) : null}

                    {/* A question halts the turn exactly as an approval does, so it
                        belongs in the same place, in the same shape. */}
                    {stream.clarify ? (
                      <View style={styles.approval}>
                        <ClarifyCard request={stream.clarify} onRespond={stream.respondToClarify} />
                      </View>
                    ) : null}
                  </View>
                }
                onScroll={onScroll}
                scrollEventThrottle={16}
                // Opens already at the last message rather than rendering from the
                // top and animating down to it. Deliberately *without*
                // `autoscrollToBottomThreshold`: following the end is what
                // `onContentSizeChange` above does, and the two would fight every
                // frame over which of them owns the offset.
                maintainVisibleContentPosition={{ startRenderingFromBottom: true }}
                onContentSizeChange={onContentSizeChange}
                onScrollBeginDrag={onScrollBeginDrag}
                onScrollEndDrag={onScrollEndDrag}
                // Dragging the transcript down takes the keyboard with it, the way
                // it does in Messages. Android has no interactive mode, so the
                // keyboard leaves on the drag instead of tracking the finger.
                keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
                // With the keyboard up, the first tap on an approval button should
                // answer it, not just close the keyboard.
                keyboardShouldPersistTaps="handled"
                // Fired once the first rows are actually laid out. Only then is
                // there an end to scroll to: `startRenderingFromBottom` puts the
                // last *entry* on screen, and the footer holding the streaming
                // tail and any approval card lives below it.
                onLoad={() => {
                  listRef.current?.scrollToEnd({ animated: false })
                  requestAnimationFrame(() => setPlaced(true))
                }}
              />

              {/* Only in manual: in the resting state there is nothing below to
                  be taken back to, and a button pointing at where you already are
                  is chrome over the transcript for nothing.

                  Sits above the floating overlay (bar plus any nudge): the
                  list now runs the full height of the stage, so the
                  button's clearance from the bottom is the measured overlay
                  height, not a fixed offset. */}
              {manual && placed ? (
                <View style={[styles.scrollButtonContainer, { bottom: overlayHeight + 14 }]}>
                  <ScrollToBottomButton onPress={follow} />
                </View>
              ) : null}

              {/* Floating above the transcript: the nudge and the composer share
                  one overlay, so the nudge rests on the bar's top edge instead
                  of pushing the list around. Anchored to the stage's bottom
                  edge — the keyboard top while it animates — so the stack
                  rides the keyboard like the old flex layout did. */}
              <View style={styles.composerOverlay} onLayout={onOverlayLayout} pointerEvents="box-none">
                {(stream.approval || stream.clarify || handoffRequest) && manual ? <ApprovalNudge onPress={follow} /> : null}

                {/* The measured frame for the list's bottom padding: the bar's
                    full laid-out height, strip and queued notice included.
                    `box-none` — a measurement-only wrapper must not be a
                    touch shield either. */}
                <View onLayout={onComposerLayout} pointerEvents="box-none">
                  <Composer
                    // The chip is absent until the session reports a model —
                    // an empty one names nothing — and inert against a backend
                    // that cannot re-point a single session (§4.1).
                    model={stream.model}
                    onPressModel={
                      backend?.capabilities.settings.sessionModel
                        ? () =>
                            openSheet({
                              kind: 'model',
                              sessionId: id,
                              currentModel: stream.model
                            })
                        : undefined
                    }
                    streaming={running}
                    offline={state !== 'open'}
                    queued={stream.outbox.length}
                    onSend={sendTyped}
                    onStop={stopTurn}
                    onVoice={
                      backend?.capabilities.media.audioIn
                        ? () => {
                            silenceSpokenReply()
                            router.push(`/voice/${id}`)
                          }
                        : undefined
                    }
                    canAttach={backend?.capabilities.media.images ?? false}
                  />
                </View>
              </View>
            </View>
          )}
        </KeyboardInset>
      </View>
    </ScheduledJobProvider>
  )
}

const styles = StyleSheet.create({
  badge: {
    position: 'absolute',
    top: -2,
    right: -4,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: 9,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center'
  },
  screen: { flex: 1 },
  flex: { flex: 1 },
  stage: { flex: 1 },
  loading: { marginTop: 32 },
  // Laid out and measured, just not watched while it happens. Carries the
  // list's own `flex: 1` — the FlashList is the stage's flex child directly,
  // so the hidden phase must stay flexed (a collapsed list before `placed`
  // would measure the wrong viewport).
  unplaced: { flex: 1, opacity: 0 },
  list: { paddingHorizontal: 16, paddingVertical: 16 },
  header: { gap: 10, paddingBottom: 6 },
  // Every transcript row's gutter, so the gap between two rows is twice this.
  entry: { paddingVertical: 9 },
  approval: { paddingTop: 7 },
  scrollButtonContainer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 14,
    alignItems: 'center',
    pointerEvents: 'box-none'
  },
  // The nudge + composer, floating over the bottom of the stage (the inset's
  // content box, i.e. the area above the keyboard). `bottom: 0` there means
  // the stack's top edge rides on the keyboard top while it animates — the
  // composer's own bottom padding tracks that — while the list behind keeps
  // its full height.
  composerOverlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0
  }
})
