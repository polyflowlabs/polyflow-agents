/**
 * UTF-8, read by hand.
 *
 * `TextDecoder` is not something every JavaScript engine this app runs on
 * has, and the two places that read an app's bytes as text need to know
 * exactly what they got: the page that is about to have a policy written in
 * front of it, and the SVG being checked for anything that runs.
 */

/**
 * The text of some UTF-8 bytes, or null when they are not well-formed UTF-8.
 *
 * Strict: a stray continuation byte, a truncated sequence, an overlong
 * encoding or a surrogate is a refusal, not a replacement character. A
 * check that read `<script` as something else because of a lenient decode
 * would not be a check.
 */
export function decodeUtf8(bytes: Uint8Array): string | null {
  const parts: string[] = []
  let chunk = ''
  let i = 0

  while (i < bytes.length) {
    const first = bytes[i]!
    let code: number
    let extra: number
    let min: number

    if (first < 0x80) {
      code = first
      extra = 0
      min = 0
    } else if (first >= 0xc2 && first <= 0xdf) {
      code = first & 0x1f
      extra = 1
      min = 0x80
    } else if (first >= 0xe0 && first <= 0xef) {
      code = first & 0x0f
      extra = 2
      min = 0x800
    } else if (first >= 0xf0 && first <= 0xf4) {
      code = first & 0x07
      extra = 3
      min = 0x10000
    } else {
      return null
    }

    for (let k = 1; k <= extra; k += 1) {
      const next = bytes[i + k]

      if (next === undefined || (next & 0xc0) !== 0x80) return null

      code = (code << 6) | (next & 0x3f)
    }

    if (code < min || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null

    chunk += String.fromCodePoint(code)
    i += extra + 1

    // Joined in pieces: one string grown a character at a time over two
    // megabytes is slow on the engines this runs on.
    if (chunk.length >= 8192) {
      parts.push(chunk)
      chunk = ''
    }
  }

  parts.push(chunk)

  return parts.join('')
}
