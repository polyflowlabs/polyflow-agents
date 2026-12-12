#include "audio.h"

#include <SDL2/SDL.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MINIMP3_IMPLEMENTATION
#include "minimp3.h"

#define MIC_RATE 16000

static bool sdl_audio;

/* ── Microphone ──────────────────────────────────────────────────────────── */

static SDL_AudioDeviceID mic_dev;
static int16_t *file_pcm;
static size_t file_samples, file_pos;
static bool mic_on;
static uint32_t mic_started, mic_sent;

static bool load_wav(const char *path, int16_t **out, size_t *samples)
{
    SDL_AudioSpec spec;
    Uint8 *buf;
    Uint32 len;
    if (!SDL_LoadWAV(path, &spec, &buf, &len)) {
        fprintf(stderr, "mic wav: %s\n", SDL_GetError());
        return false;
    }
    SDL_AudioCVT cvt;
    SDL_BuildAudioCVT(&cvt, spec.format, spec.channels, spec.freq, AUDIO_S16LSB, 1, MIC_RATE);
    cvt.len = (int)len;
    cvt.buf = malloc((size_t)len * (size_t)(cvt.len_mult > 0 ? cvt.len_mult : 1));
    memcpy(cvt.buf, buf, len);
    SDL_FreeWAV(buf);
    /* SDL_ConvertAudio is what sets len_cvt; a file already in the mic format
       skips it, and would otherwise read as zero samples. */
    if (cvt.needed) SDL_ConvertAudio(&cvt);
    else cvt.len_cvt = cvt.len;
    *out = (int16_t *)cvt.buf;
    *samples = (size_t)cvt.len_cvt / 2;
    return true;
}

void audio_init(const char *mic_wav_path, bool no_devices)
{
    sdl_audio = !no_devices && SDL_InitSubSystem(SDL_INIT_AUDIO) == 0;
    if (!sdl_audio && !no_devices) fprintf(stderr, "audio: no SDL audio (%s); speech will be timed, not heard\n", SDL_GetError());
    if (mic_wav_path && !load_wav(mic_wav_path, &file_pcm, &file_samples)) file_pcm = NULL;
}

bool audio_mic_start(void)
{
    mic_on = true;
    mic_started = SDL_GetTicks();
    mic_sent = 0;
    file_pos = 0;
    if (!file_pcm && sdl_audio && SDL_GetNumAudioDevices(1) > 0) {
        SDL_AudioSpec want = {0}, have;
        want.freq = MIC_RATE;
        want.format = AUDIO_S16LSB;
        want.channels = 1;
        want.samples = 512;
        mic_dev = SDL_OpenAudioDevice(NULL, 1, &want, &have, 0);
        if (mic_dev) SDL_PauseAudioDevice(mic_dev, 0);
    }
    return true;
}

void audio_mic_stop(void)
{
    mic_on = false;
    if (mic_dev) {
        SDL_CloseAudioDevice(mic_dev);
        mic_dev = 0;
    }
}

size_t audio_mic_read(int16_t *out, size_t max)
{
    if (!mic_on) return 0;
    if (mic_dev) return SDL_DequeueAudio(mic_dev, out, (Uint32)(max * 2)) / 2;

    /* A file or silence, paced to real time so the bridge sees a real stream. */
    uint32_t due = (SDL_GetTicks() - mic_started) * (MIC_RATE / 1000);
    size_t n = due > mic_sent ? due - mic_sent : 0;
    if (n > max) n = max;
    for (size_t i = 0; i < n; i++) out[i] = file_pcm && file_pos < file_samples ? file_pcm[file_pos++] : 0;
    mic_sent += (uint32_t)n;
    return n;
}

/* ── Speaker ─────────────────────────────────────────────────────────────── */

static uint8_t *clip;
static size_t clip_len, clip_cap;
static char clip_mime[32];
static SDL_AudioDeviceID out_dev;
static bool playing;
static uint32_t fake_until;

void audio_play_begin(const char *mime, size_t total)
{
    audio_play_stop();
    snprintf(clip_mime, sizeof clip_mime, "%s", mime);
    clip_len = 0;
    if (total > clip_cap) {
        clip = realloc(clip, total);
        clip_cap = total;
    }
}

void audio_play_data(const uint8_t *data, size_t len)
{
    if (clip_len + len > clip_cap) {
        clip_cap = (clip_len + len) * 2;
        clip = realloc(clip, clip_cap);
    }
    memcpy(clip + clip_len, data, len);
    clip_len += len;
}

static bool decode(int16_t **pcm, size_t *samples, int *rate, int *channels)
{
    if (strstr(clip_mime, "mpeg") || strstr(clip_mime, "mp3")) {
        mp3dec_t dec;
        mp3dec_init(&dec);
        size_t cap = 1 << 16, n = 0, off = 0;
        int16_t *buf = malloc(cap * 2);
        mp3dec_frame_info_t info;
        short frame[MINIMP3_MAX_SAMPLES_PER_FRAME];
        *rate = 0;
        while (off < clip_len) {
            int got = mp3dec_decode_frame(&dec, clip + off, (int)(clip_len - off), frame, &info);
            if (info.frame_bytes == 0) break;
            off += (size_t)info.frame_bytes;
            if (got <= 0) continue;
            *rate = info.hz;
            *channels = info.channels;
            size_t add = (size_t)got * (size_t)info.channels;
            if (n + add > cap) {
                cap = (n + add) * 2;
                buf = realloc(buf, cap * 2);
            }
            memcpy(buf + n, frame, add * 2);
            n += add;
        }
        *pcm = buf;
        *samples = n;
        return *rate > 0;
    }

    SDL_RWops *rw = SDL_RWFromConstMem(clip, (int)clip_len);
    SDL_AudioSpec spec;
    Uint8 *buf;
    Uint32 len;
    if (!SDL_LoadWAV_RW(rw, 1, &spec, &buf, &len) || spec.format != AUDIO_S16LSB) return false;
    *pcm = malloc(len);
    memcpy(*pcm, buf, len);
    SDL_FreeWAV(buf);
    *samples = len / 2;
    *rate = spec.freq;
    *channels = spec.channels;
    return true;
}

void audio_play_end(void)
{
    int16_t *pcm = NULL;
    size_t samples = 0;
    int rate = 16000, channels = 1;
    playing = true;
    fake_until = 0;

    if (!decode(&pcm, &samples, &rate, &channels)) {
        fprintf(stderr, "audio: could not decode %s (%zu bytes)\n", clip_mime, clip_len);
        free(pcm);
        fake_until = SDL_GetTicks() + 500;
        return;
    }

    uint32_t ms = (uint32_t)(samples * 1000 / ((size_t)rate * (size_t)channels));
    printf("[sim] speaking %u ms of %s\n", ms, clip_mime);

    if (sdl_audio && SDL_GetNumAudioDevices(0) > 0) {
        SDL_AudioSpec want = {0}, have;
        want.freq = rate;
        want.format = AUDIO_S16LSB;
        want.channels = (Uint8)channels;
        want.samples = 1024;
        out_dev = SDL_OpenAudioDevice(NULL, 0, &want, &have, 0);
    }
    if (out_dev) {
        SDL_QueueAudio(out_dev, pcm, (Uint32)(samples * 2));
        SDL_PauseAudioDevice(out_dev, 0);
    } else {
        fake_until = SDL_GetTicks() + ms;
    }
    free(pcm);
}

void audio_play_stop(void)
{
    if (out_dev) {
        SDL_CloseAudioDevice(out_dev);
        out_dev = 0;
    }
    playing = false;
    fake_until = 0;
}

bool audio_play_finished(void)
{
    if (!playing) return false;
    bool done = out_dev ? SDL_GetQueuedAudioSize(out_dev) == 0 : SDL_GetTicks() >= fake_until;
    if (done) audio_play_stop();
    return done;
}
