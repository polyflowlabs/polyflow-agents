/**
 * Reading an agent's reply aloud (§7.9).
 *
 * Voice is push-to-talk: a dictated message goes out through chat's own send
 * path, and when the agent's turn ends its answer is synthesised by the host
 * (`/api/audio/speak`) and played. Everything here is the pure half of that:
 * which text is the answer, and what of it can be said.
 */

import type { TranscriptEntry } from '@/domain'

/**
 * The most the host is asked to say.
 *
 * Synthesis time and the wait before audio starts both grow with length, and
 * a reply longer than this is one you read rather than listen to. The cut is
 * made at a sentence end where there is one, so speech does not stop mid-word.
 */
export const MAX_SPOKEN_CHARS = 1200

/**
 * The answer to the message at `sentAt` in the transcript: the last agent
 * message after it.
 *
 * An agent often says something before it calls a tool ("Let me check the
 * forecast") and then answers after the tool returns. Only the last one is the
 * answer; reading the preamble aloud as well would repeat what you already
 * waited through.
 */
export function replyAfter(entries: TranscriptEntry[], sentAt: number): string | null {
  for (let index = entries.length - 1; index >= sentAt && index >= 0; index--) {
    const entry = entries[index]

    if (entry.kind === 'message' && entry.role === 'agent' && entry.text.trim()) return entry.text
  }

  return null
}

/**
 * Markdown, as it would be read aloud.
 *
 * Replies are written for the screen: emphasis markers, headings, list
 * bullets, links and code fences. Synthesisers read some of that literally
 * ("asterisk asterisk") and stumble on the rest, so it is reduced to the words
 * a person would say. Code blocks are dropped rather than read out; the text
 * transcript still has them.
 */
export function speakableText(markdown: string, limit: number = MAX_SPOKEN_CHARS): string {
  const text = markdown
    // Fenced code blocks: not something to listen to.
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    // Images go entirely; links keep their words.
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Bare URLs and HTML tags.
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    // Line-leading markup: headings, quotes, bullets, numbered items.
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    // Table rules and pipes.
    .replace(/^\s*\|?\s*:?-{3,}.*$/gm, ' ')
    .replace(/\|/g, ' ')
    // Inline code keeps its content; emphasis keeps its words.
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/\*(\S(?:.*?\S)?)\*/g, '$1')
    // Underscore italics only at word edges, so `snake_case` names survive.
    .replace(/(^|\W)_(\S(?:.*?\S)?)_(?=\W|$)/g, '$1$2')
    .replace(/~~(.+?)~~/g, '$1')
    // Horizontal rules, then whatever whitespace is left.
    .replace(/^\s*([-*_])\s*(\1\s*){2,}$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  return truncateAtSentence(text, limit)
}

function truncateAtSentence(text: string, limit: number): string {
  if (text.length <= limit) return text

  const head = text.slice(0, limit)
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '))

  // Too early a sentence end would throw most of the reply away; a word
  // boundary is the better cut then.
  if (end > limit / 2) return head.slice(0, end + 1)

  const space = head.lastIndexOf(' ')

  return `${space > 0 ? head.slice(0, space) : head}…`
}
