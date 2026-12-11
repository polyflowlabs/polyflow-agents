/* Simulator audio: a real mic and speaker through SDL when there are any,
 * a WAV file or silence for the mic when not, and a timed fake when nothing
 * can play. The board HAL replaces all of this with I2S + the codec. */
#ifndef CHARM_SIM_AUDIO_H
#define CHARM_SIM_AUDIO_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

void audio_init(const char *mic_wav_path, bool no_devices);

bool audio_mic_start(void);
void audio_mic_stop(void);
/* PCM captured since the last call (16 kHz mono). */
size_t audio_mic_read(int16_t *out, size_t max_samples);

void audio_play_begin(const char *mime, size_t total);
void audio_play_data(const uint8_t *data, size_t len);
void audio_play_end(void);
void audio_play_stop(void);
/* True once, when the clip has finished. */
bool audio_play_finished(void);

#endif
