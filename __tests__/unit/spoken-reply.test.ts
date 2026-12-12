/**
 * Reading a reply aloud: which text is the answer, and what of it is said.
 */

import { describe, it, expect, beforeEach } from '@jest/globals'

import type { TranscriptEntry } from '@/domain'
import { useChatInbox } from '@/state/chat-inbox'
import { MAX_SPOKEN_CHARS, replyAfter, speakableText } from '@/state/spoken-reply'

function message(role: 'user' | 'agent', text: string, at = 0): TranscriptEntry {
  return { kind: 'message', id: `${role}-${at}-${text.length}`, role, text, at }
}

describe('replyAfter', () => {
  it('takes the last agent message after the one sent', () => {
    const entries: TranscriptEntry[] = [
      message('user', 'earlier question'),
      message('agent', 'earlier answer'),
      message('user', 'what is the weather'),
      message('agent', 'Let me check.'),
      { kind: 'tool', id: 't', call: { id: '1', name: 'web_search', summary: 'weather', status: 'ok', startedAt: 0 } },
      message('agent', 'Forty-seven and clear.')
    ]

    expect(replyAfter(entries, 2)).toBe('Forty-seven and clear.')
  })

  it('never reaches back before the message for an older answer', () => {
    const entries: TranscriptEntry[] = [message('agent', 'old answer'), message('user', 'new question')]

    expect(replyAfter(entries, 1)).toBeNull()
  })

  it('skips blank agent messages', () => {
    const entries: TranscriptEntry[] = [message('user', 'q'), message('agent', 'real answer'), message('agent', '   ')]

    expect(replyAfter(entries, 0)).toBe('real answer')
  })
})

describe('speakableText', () => {
  it('drops emphasis, headings and bullets but keeps the words', () => {
    expect(speakableText('## Today\n- It is **7:15 PM** on *Friday*\n- ~~cold~~ mild')).toBe(
      'Today It is 7:15 PM on Friday cold mild'
    )
  })

  it('keeps link text and drops URLs, images and code blocks', () => {
    const reply = 'See [the forecast](https://example.com/x) or https://example.com.\n![map](a.png)\n```sh\nls -la\n```\nDone.'

    expect(speakableText(reply)).toBe('See the forecast or Done.')
  })

  it('keeps inline code content and snake_case names', () => {
    expect(speakableText('Run `npm test` in my_project and _then_ wait.')).toBe('Run npm test in my_project and then wait.')
  })

  it('cuts long replies at a sentence end', () => {
    const sentence = 'This is a sentence that goes on for a while. '
    const spoken = speakableText(sentence.repeat(60))

    expect(spoken.length).toBeLessThanOrEqual(MAX_SPOKEN_CHARS)
    expect(spoken.endsWith('while.')).toBe(true)
  })
})

describe('chat inbox', () => {
  beforeEach(() => useChatInbox.setState({ pending: null }))

  it('carries the spoken-reply flag to the session it was sent to', () => {
    useChatInbox.getState().submit('s1', 'hello', { speakReply: true })

    expect(useChatInbox.getState().take('s2')).toBeNull()
    expect(useChatInbox.getState().take('s1')).toEqual({ text: 'hello', images: [], speakReply: true })
  })

  it('defaults to a silent reply', () => {
    useChatInbox.getState().submit('s1', 'typed on home')

    expect(useChatInbox.getState().take('s1')?.speakReply).toBe(false)
  })
})
