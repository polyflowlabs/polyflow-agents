import { LinearGradient } from 'expo-linear-gradient'
import { useEffect, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, View } from 'react-native'

import type { HandoffDecision, HandoffRequest } from '@/domain'

import { useGradient, useTheme } from '../ThemeProvider'
import { Icon } from './Icon'
import { Text } from './Text'

/**
 * The card that asks before a task leaves for the cloud agent (§7.22).
 *
 * In the transcript like the approval card (§7.6), and for the same reason:
 * it halts one conversation, not the app. What it is for is different. An
 * approval asks whether a command may run here; this asks whether a piece of
 * text may leave. So the text is the card: all of it, in a box that scrolls
 * rather than one that cuts, because the part that is cut is the part nobody
 * read. Nothing has been sent while this is on screen.
 *
 * Two answers and no third. "Allow" is for this task only; letting a project
 * hand off without asking is a setting on the project, made on purpose, not a
 * button to hit by habit here.
 */
export function HandoffCard({
  request,
  hostName,
  busy,
  error,
  onRespond
}: {
  request: HandoffRequest
  /** The machine the text would leave. */
  hostName: string
  busy: boolean
  /** Why the last answer was not taken, if it was not. */
  error?: string | null
  onRespond: (decision: HandoffDecision) => void
}) {
  const theme = useTheme()
  const gradient = useGradient()
  const remaining = useCountdown(request.expiresAt)
  const expired = remaining !== null && remaining <= 0

  return (
    <View
      style={[
        styles.card,
        theme.shadow.card,
        {
          backgroundColor: theme.color.surface,
          borderColor: expired ? theme.color.border : theme.color.warning200,
          borderRadius: theme.radius.card
        }
      ]}
    >
      <View style={styles.head}>
        <View style={[styles.badge, { backgroundColor: expired ? theme.color.bgSubtle : theme.color.warning50 }]}>
          <Icon name="paper-plane" size={16} color={expired ? theme.color.gray400 : theme.color.warning700} />
        </View>
        <View style={styles.headText}>
          <Text variant="rowLabelStrong">{expired ? 'Not sent' : 'Send this to the cloud agent?'}</Text>
          <Text variant="monoSmall">{`${request.text.length} characters`}</Text>
        </View>
        {expired || remaining === null ? null : <Deadline remaining={remaining} />}
      </View>

      <Text variant="body">
        {`Your agent wrote this task for the cloud agent. This text, and only this text, would leave ${hostName}. Read it for anything private.`}
      </Text>

      <ScrollView
        style={[styles.text, { backgroundColor: theme.color.bgSubtle, borderRadius: theme.radius.control }]}
        contentContainerStyle={styles.textContent}
        nestedScrollEnabled
      >
        <Text variant="mono" color={theme.color.gray800} selectable>
          {request.text}
        </Text>
      </ScrollView>

      {error ? (
        <Text variant="secondary" color={theme.color.error700}>
          {error}
        </Text>
      ) : null}

      {expired ? (
        <Text variant="secondary" color={theme.color.gray500}>
          No answer in time, so nothing was sent. Ask again to send it.
        </Text>
      ) : (
        <View style={styles.actions}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            onPress={() => onRespond('deny')}
            style={[styles.secondary, { borderColor: theme.color.border, borderRadius: theme.radius.control }]}
          >
            <Text variant="rowLabelStrong">Not now</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            onPress={() => onRespond('allow')}
            style={styles.primaryWrap}
          >
            <LinearGradient
              colors={gradient.colors}
              start={gradient.start}
              end={gradient.end}
              style={[styles.primary, { borderRadius: theme.radius.control, opacity: busy ? 0.6 : 1 }]}
            >
              <Text variant="rowLabelStrong" color={theme.color.onAccent}>
                Allow
              </Text>
            </LinearGradient>
          </Pressable>
        </View>
      )}
    </View>
  )
}

/** `m:ss` left, in mono because it is machine data. */
function Deadline({ remaining }: { remaining: number }) {
  const theme = useTheme()
  const seconds = Math.max(0, Math.ceil(remaining / 1000))

  return (
    <Text variant="monoSmall" color={seconds <= 30 ? theme.color.error700 : theme.color.warning700}>
      {`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}
    </Text>
  )
}

/** Milliseconds left, recomputed from the timestamp each second; null when there is no deadline. */
function useCountdown(expiresAt: number | null): number | null {
  const [remaining, setRemaining] = useState(() => (expiresAt === null ? null : expiresAt - Date.now()))

  useEffect(() => {
    if (expiresAt === null) {
      setRemaining(null)

      return
    }

    setRemaining(expiresAt - Date.now())

    const timer = setInterval(() => {
      const left = expiresAt - Date.now()

      setRemaining(left)

      if (left <= 0) clearInterval(timer)
    }, 1000)

    return () => clearInterval(timer)
  }, [expiresAt])

  return remaining
}

const styles = StyleSheet.create({
  card: { padding: 14, gap: 11, borderWidth: 1 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 11 },
  badge: { width: 38, height: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  headText: { flex: 1, minWidth: 0, gap: 2 },
  // Tall enough to read a real task without leaving the card, and it scrolls
  // for the rest: the whole text is always reachable.
  text: { maxHeight: 260 },
  textContent: { padding: 12 },
  actions: { flexDirection: 'row', gap: 10 },
  secondary: { flex: 1, height: 52, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
  primaryWrap: { flex: 1 },
  primary: { height: 52, alignItems: 'center', justifyContent: 'center' }
})
