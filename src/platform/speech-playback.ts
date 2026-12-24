/**
 * Playing synthesised speech (§7.9).
 *
 * The host returns speech as a base64 data URL. It is written to a cache file
 * and played from there: the native players take a file or a URL, and a data
 * URL is neither on every platform.
 *
 * One clip at a time. Starting another, or calling `stopSpeech()`, ends the
 * one playing and deletes its file.
 */

import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio'
import { File, Paths } from 'expo-file-system'

interface Playing {
  player: AudioPlayer
  file: File
}

let current: Playing | null = null

const EXTENSIONS: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/aac': 'aac',
  'audio/mp4': 'm4a'
}

/** Play a clip, ending any clip already playing. Resolves once it has started. */
export async function playSpeech(dataUrl: string, mimeType: string): Promise<void> {
  stopSpeech()

  const comma = dataUrl.indexOf(',')
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
  const extension = EXTENSIONS[mimeType.split(';')[0].trim().toLowerCase()] ?? 'mp3'
  const file = new File(Paths.cache, `spoken-reply-${Date.now()}.${extension}`)

  await file.write(base64, { encoding: 'base64' })

  // The voice screen leaves the session able to record, and on iOS a
  // record-capable session plays through the earpiece rather than the
  // speaker: a reply would come out as a whisper you hold to your ear.
  await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true })

  const player = createAudioPlayer({ uri: file.uri })
  const playing: Playing = { player, file }

  current = playing

  player.addListener('playbackStatusUpdate', status => {
    if (status.didJustFinish && current === playing) stopSpeech()
  })
  player.play()
}

/** Stop whatever is playing, if anything. Safe to call at any time. */
export function stopSpeech(): void {
  const playing = current

  if (!playing) return

  current = null

  try {
    playing.player.pause()
    playing.player.remove()
  } catch {
    // Already released by the native side; nothing left to stop.
  }

  try {
    if (playing.file.exists) playing.file.delete()
  } catch {
    // A leftover file in the cache directory is harmless; the OS clears it.
  }
}
