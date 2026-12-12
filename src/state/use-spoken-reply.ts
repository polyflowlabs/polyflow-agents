/**
 * Read a dictated message's answer aloud when the turn ends (§7.9).
 *
 * Chat arms it when it sends a message voice marked for a spoken reply, at the
 * transcript length the message was sent at. Once a turn has run and stopped,
 * the last agent message after that point is synthesised by the host and
 * played. Anything else the person does first (typing a message, stopping the
 * turn, opening voice again, leaving the screen) disarms it and silences a
 * reply already playing, because by then it answers a question they have moved
 * on from.
 *
 * Failure is quiet: the answer is already on screen as text, so a synthesis or
 * playback error costs the audio and nothing else.
 */

import { useCallback, useEffect, useRef } from 'react'

import type { AgentBackend, TranscriptEntry } from '@/domain'
import { playSpeech, stopSpeech } from '@/platform/speech-playback'
import { replyAfter, speakableText } from '@/state/spoken-reply'

interface Armed {
  /** Transcript length when the message was sent; its answer comes after. */
  sentAt: number
  /** Whether the turn has been seen running. Until then, idle is not "done". */
  sawTurn: boolean
}

export interface SpokenReply {
  arm: (sentAt: number) => void
  /** Forget the pending reply and stop any reply playing. */
  silence: () => void
}

export function useSpokenReply(backend: AgentBackend | null, entries: TranscriptEntry[], running: boolean): SpokenReply {
  const armed = useRef<Armed | null>(null)
  /** Bumped by every arm and silence, so a late synthesis can tell it is stale. */
  const generation = useRef(0)

  const silence = useCallback(() => {
    armed.current = null
    generation.current += 1
    stopSpeech()
  }, [])

  const arm = useCallback((sentAt: number) => {
    stopSpeech()
    generation.current += 1
    armed.current = { sentAt, sawTurn: false }
  }, [])

  useEffect(() => {
    const pending = armed.current

    if (!pending) return

    if (running) {
      pending.sawTurn = true

      return
    }

    // Idle before the turn started is the send still in flight (or waiting in
    // the outbox), not an answer.
    if (!pending.sawTurn) return

    armed.current = null

    const answer = replyAfter(entries, pending.sentAt)
    const speech = answer ? speakableText(answer) : ''

    if (!speech || !backend?.capabilities.media.audioOut) return

    const mine = generation.current

    void (async () => {
      try {
        const clip = await backend.speak(speech)

        if (generation.current === mine) await playSpeech(clip.dataUrl, clip.mimeType)
      } catch {
        // The answer is on screen; without audio it is still an answer.
      }
    })()
  }, [backend, entries, running])

  // Leaving the conversation ends its reply.
  useEffect(() => silence, [silence])

  return { arm, silence }
}
