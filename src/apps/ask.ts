/**
 * One question to the agent, one text answer (`docs/artifacts.md` §8.4).
 *
 * What an app's `polyflow.ask()` becomes. Built on the same four calls a
 * chat uses — subscribe, prompt, the stream, cancel — rather than a method
 * of its own on the backend, so a question from an app passes everything a
 * message from a person does and no backend had to learn a second way in.
 *
 * It asks whichever agent the given backend is; the caller passes the
 * backend it loaded the app through, which is the agent that built it.
 */

import type { AgentBackend, SessionId, SessionUpdate } from '@/domain'

import { MAX_ANSWER_CHARS } from './bridge'

/** How long an answer may take before the turn is cancelled. Local models are slow; this is generous. */
export const ASK_TIMEOUT_MS = 180_000

/**
 * A failure in words an app may be given.
 *
 * Everything else that can go wrong on the way — a refused connection, a
 * host's own error text — may name the host or its address, which an app
 * must never learn; the screen tells those apart by this class and gives
 * the app one fixed sentence instead.
 */
export class AskError extends Error {
  override readonly name = 'AskError'
}

/** By name as well as by class: a subclass of `Error` does not survive every build's transforms as one. */
export function isAskError(error: unknown): error is AskError {
  return error instanceof AskError || (error instanceof Error && error.name === 'AskError')
}

export interface AskOptions {
  timeoutMs?: number
  /** Aborted when the app is closed: the turn is cancelled and the promise rejects. */
  signal?: AbortSignal
}

/**
 * Send `text` as one turn of `sessionId` and resolve with the reply's text.
 *
 * The reply is everything the agent said in the turn, in order. A snapshot
 * (`agent_message_snapshot`) restates the message being streamed rather
 * than adding to it, so it replaces what has arrived since the last tool
 * call and nothing before it.
 *
 * **Nobody is watching this conversation.** So anything the agent stops to
 * ask is answered for it, in the negative: an approval is denied and a
 * question is told there is no one to answer. An app must not be a way to
 * get a command approved that a person would have been shown.
 *
 * Rejects on an error from the host, on a turn that ends any way but
 * normally, on the timeout, and on `signal`; in the last two the turn is
 * cancelled first so it does not run on unheard.
 */
export function askAgentOnce(backend: AgentBackend, sessionId: SessionId, text: string, options: AskOptions = {}): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    /** Text from segments that are finished: before a tool call, or before a snapshot's message began. */
    let settled = ''
    /** The message being streamed now. */
    let current = ''
    let done = false

    let unsubscribe: () => void = () => undefined

    const finish = (outcome: { answer: string } | { error: Error }, cancel = false) => {
      if (done) return

      done = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      unsubscribe()

      if (cancel) void backend.cancel(sessionId).catch(() => undefined)

      if ('error' in outcome) reject(outcome.error)
      else resolve(outcome.answer)
    }

    const onUpdate = (update: SessionUpdate) => {
      if (done) return

      switch (update.kind) {
        case 'agent_message_chunk':
          current += update.text

          // An answer with no end is cut off rather than collected forever.
          if (settled.length + current.length > MAX_ANSWER_CHARS * 2) finish({ error: new AskError('The answer was too long.') }, true)

          break

        case 'agent_message_snapshot':
          current = update.text

          break

        case 'tool_call':
          // What was said before a tool ran is kept; the next message starts clean.
          if (current) {
            settled += `${current}\n\n`
            current = ''
          }

          break

        case 'permission_request':
          void backend.respondToPermission(update.req.id, 'deny', sessionId).catch(() => undefined)

          break

        case 'clarify_request':
          void backend
            .respondToClarify(update.req.id, 'No one is here to answer: this request came from an app. Carry on without asking, or say what you could not do.')
            .catch(() => undefined)

          break

        case 'error':
          finish({ error: new AskError('The agent could not answer.') })

          break

        case 'turn_complete': {
          const answer = (settled + current).trim().slice(0, MAX_ANSWER_CHARS)

          if (update.stopReason === 'end_turn' || (update.stopReason === 'max_tokens' && answer)) finish({ answer })
          else finish({ error: new AskError(update.stopReason === 'cancelled' ? 'The question was cancelled.' : 'The agent could not answer.') })

          break
        }

        default:
          break
      }
    }

    const onAbort = () => finish({ error: new AskError('The app was closed.') }, true)
    const timer = setTimeout(() => finish({ error: new AskError('The agent took too long to answer.') }, true), options.timeoutMs ?? ASK_TIMEOUT_MS)

    unsubscribe = backend.subscribe(sessionId, onUpdate)

    // A sink that was answered while subscribing has already finished.
    if (done) {
      unsubscribe()

      return
    }

    if (options.signal?.aborted) {
      onAbort()

      return
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })

    backend.prompt(sessionId, [{ kind: 'text', text }]).catch((error: unknown) => {
      finish({ error: error instanceof Error ? error : new Error(String(error)) })
    })
  })
}
