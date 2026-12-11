/*
 * charm core: everything about the device that is not hardware.
 *
 * The protocol state machine, the card queue and the LVGL screens live here,
 * and talk to the outside world only through `charm_hal_t`. The same code runs
 * in the desktop simulator (charm/sim) and, with a board HAL, on the
 * ESP32-S3 (docs/charm.md §2).
 *
 * Threading: single-threaded. Call every charm_* function from the thread
 * that runs lv_timer_handler(). A platform that captures audio on another
 * thread queues it and hands it over from the UI thread.
 *
 * The wire contract mirrors host/polyflow_agents_push/charm/protocol.py.
 */
#ifndef CHARM_H
#define CHARM_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define CHARM_PROTO_VERSION 1

/* First byte of every binary frame. */
#define CHARM_BIN_PTT_AUDIO 0x01 /* up: PCM s16le, 16 kHz, mono */
#define CHARM_BIN_SNAP_JPEG 0x02 /* up: JPEG still */
#define CHARM_BIN_SAY_AUDIO 0x03 /* down: TTS bytes in say.start's mime */

#define CHARM_PTT_SAMPLE_RATE 16000
#define CHARM_PTT_MAX_MS 60000

#define CHARM_SCREEN_SIZE 466

typedef enum {
    CHARM_HAPTIC_TAP,    /* a button press acknowledged */
    CHARM_HAPTIC_DOUBLE, /* listening started */
    CHARM_HAPTIC_ALERT,  /* a `now` card arrived */
} charm_haptic_t;

typedef struct {
    /* Network: one WebSocket to the bridge. Return false if not sent. */
    bool (*send_text)(const char *json);
    bool (*send_binary)(const uint8_t *data, size_t len);

    /* Microphone: start delivering PCM via charm_mic_pcm(). */
    bool (*mic_start)(void);
    void (*mic_stop)(void);

    /* Speaker: a clip arrives as begin, data..., end. Call
     * charm_playback_done() when the last sample has played. */
    void (*play_begin)(const char *mime, size_t total_bytes);
    void (*play_data)(const uint8_t *data, size_t len);
    void (*play_end)(void);
    void (*play_stop)(void);

    void (*haptic)(charm_haptic_t pattern);

    int (*battery_percent)(void); /* -1 if unknown */
    bool (*is_charging)(void);

    uint32_t (*millis)(void);
    void (*log)(const char *line);
} charm_hal_t;

typedef struct {
    const char *device_id;
    const char *token;
    const char *fw;
} charm_identity_t;

typedef enum {
    CHARM_IN_PTT_DOWN,   /* side button pressed, or long-press on the face */
    CHARM_IN_PTT_UP,
    CHARM_IN_PTT_CANCEL, /* swiped away mid-recording */
    CHARM_IN_RAISE,      /* IMU: lifted / wrist turned */
    CHARM_IN_LOWER,
    CHARM_IN_DND_TOGGLE,
    CHARM_IN_BACK,       /* dismiss what is on screen */
} charm_input_t;

/* Build the UI on the active LVGL screen. lv_init() and a display first. */
void charm_init(const charm_hal_t *hal, const charm_identity_t *id);

/* The platform's socket opened / closed. The core sends hello on open. */
void charm_net_up(void);
void charm_net_down(void);

/* One whole WebSocket message from the bridge. */
void charm_net_text(const char *text, size_t len);
void charm_net_binary(const uint8_t *data, size_t len);

/* Microphone samples while recording (16 kHz mono). */
void charm_mic_pcm(const int16_t *samples, size_t count);

void charm_input(charm_input_t input);

/* A camera still to send with the next turn. */
void charm_snap(const uint8_t *jpeg, size_t len);

/* Press a button on the card on screen (0 or 1); -1 dismisses it. */
void charm_card_action(int index);

/* A typed turn: the simulator's keyboard, or a canned reply. */
void charm_text_turn(const char *text);

void charm_playback_done(void);

/* Call every 10–50 ms, after lv_timer_handler(). */
void charm_tick(void);

/* For the simulator's status line and the checks. */
typedef struct {
    bool online;
    bool raised;
    bool dnd;
    int turn_state; /* 0 idle, 1 listening, 2 thinking, 3 speaking, 4 error */
    int cards;
    const char *last_reply;
} charm_status_t;

charm_status_t charm_status(void);

#ifdef __cplusplus
}
#endif

#endif /* CHARM_H */
