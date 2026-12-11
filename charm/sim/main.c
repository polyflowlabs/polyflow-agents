/*
 * charm-sim: the device, on a desktop.
 *
 * Runs the real core (charm/core) against the real bridge, with SDL standing
 * in for the board: a 466 × 466 window for the AMOLED, the mouse for touch,
 * the keyboard for the side button and the IMU, your laptop's mic and speaker
 * for audio (or a WAV file and silence when there are none).
 *
 *   SPACE (hold)  push-to-talk            R  raise / lower (the IMU "glance")
 *   1 / 2         card buttons            D  do not disturb
 *   ESC           dismiss / back          C  send --snap JPEG as a photo
 *   T             send --say as a typed turn
 *   Q             quit
 *
 * Headless, for CI and screenshots:
 *   charm-sim --headless --script "until:online;raise;shot:face.bmp;ptt:1200;until:idle;quit"
 */
#define _POSIX_C_SOURCE 200809L
#include <SDL2/SDL.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "audio.h"
#include "charm.h"
#include "lvgl.h"
#include "ws.h"

static struct {
    const char *url;
    const char *device_id;
    const char *token;
    const char *mic_wav;
    const char *snap;
    const char *say;
    const char *script;
    bool headless;
    bool no_audio;
} opt = {
    .url = "ws://127.0.0.1:8765/api/plugins/polyflow_agents_push/charm/ws",
    .device_id = "sim",
    .token = "dev-token",
    .say = "What's on my calendar today?",
};

static ws_t *ws;
static bool quit;
static int exit_code;
static uint32_t next_connect;
static bool raised;

/* ── HAL ─────────────────────────────────────────────────────────────────── */

static bool hal_send_text(const char *json)
{
    return ws && ws_send(ws, 0x1, (const uint8_t *)json, strlen(json)) == 0;
}

static bool hal_send_binary(const uint8_t *data, size_t len)
{
    return ws && ws_send(ws, 0x2, data, len) == 0;
}

static void hal_haptic(charm_haptic_t pattern)
{
    static const char *names[] = {"tap", "double", "ALERT"};
    printf("[sim] haptic: %s\n", names[pattern]);
}

static int hal_battery(void) { return 82; }
static bool hal_charging(void) { return false; }
static uint32_t hal_millis(void) { return SDL_GetTicks(); }
static void hal_log(const char *line) { printf("[charm] %s\n", line); }

static const charm_hal_t hal = {
    .send_text = hal_send_text,
    .send_binary = hal_send_binary,
    .mic_start = audio_mic_start,
    .mic_stop = audio_mic_stop,
    .play_begin = audio_play_begin,
    .play_data = audio_play_data,
    .play_end = audio_play_end,
    .play_stop = audio_play_stop,
    .haptic = hal_haptic,
    .battery_percent = hal_battery,
    .is_charging = hal_charging,
    .millis = hal_millis,
    .log = hal_log,
};

/* ── Network ─────────────────────────────────────────────────────────────── */

static void on_message(int opcode, const uint8_t *data, size_t len, void *ctx)
{
    if (opcode == 0x1) charm_net_text((const char *)data, len);
    else charm_net_binary(data, len);
}

static void pump_network(void)
{
    if (!ws && SDL_GetTicks() >= next_connect) {
        char err[256];
        ws = ws_connect(opt.url, err, sizeof err);
        if (ws) {
            printf("[sim] connected to %s\n", opt.url);
            charm_net_up();
        } else {
            printf("[sim] %s; retrying\n", err);
            next_connect = SDL_GetTicks() + 2000;
        }
    }
    if (ws && ws_poll(ws, on_message, NULL) < 0) {
        printf("[sim] connection closed\n");
        ws_close(ws);
        ws = NULL;
        next_connect = SDL_GetTicks() + 2000;
        charm_net_down();
    }
}

/* ── Snapshots ───────────────────────────────────────────────────────────── */

/* A BMP of the screen, with the area outside the round panel greyed so the
 * picture shows what the device does. */
static void screenshot(const char *path)
{
    lv_refr_now(NULL);
    lv_draw_buf_t *snap = lv_snapshot_take(lv_screen_active(), LV_COLOR_FORMAT_XRGB8888);
    if (!snap) {
        fprintf(stderr, "[sim] snapshot failed\n");
        return;
    }
    int w = snap->header.w, h = snap->header.h;
    uint32_t stride = snap->header.stride;
    int row = (w * 3 + 3) & ~3;
    uint32_t size = 54 + (uint32_t)(row * h);
    uint8_t header[54] = {'B', 'M'};
    memcpy(header + 2, &size, 4);
    header[10] = 54;
    header[14] = 40;
    memcpy(header + 18, &w, 4);
    memcpy(header + 22, &h, 4);
    header[26] = 1;
    header[28] = 24;

    FILE *f = fopen(path, "wb");
    if (!f) {
        lv_draw_buf_destroy(snap);
        return;
    }
    fwrite(header, 1, 54, f);
    uint8_t *line = calloc(1, (size_t)row);
    float r = w / 2.0f;
    for (int y = h - 1; y >= 0; y--) {
        const uint8_t *src = snap->data + (size_t)y * stride;
        for (int x = 0; x < w; x++) {
            float dx = x + 0.5f - r, dy = y + 0.5f - r;
            bool inside = dx * dx + dy * dy <= r * r;
            line[x * 3 + 0] = inside ? src[x * 4 + 0] : 0x2A;
            line[x * 3 + 1] = inside ? src[x * 4 + 1] : 0x2A;
            line[x * 3 + 2] = inside ? src[x * 4 + 2] : 0x2A;
        }
        fwrite(line, 1, (size_t)row, f);
    }
    free(line);
    fclose(f);
    lv_draw_buf_destroy(snap);
    printf("[sim] wrote %s\n", path);
}

/* ── Inputs ──────────────────────────────────────────────────────────────── */

static uint8_t *read_file(const char *path, size_t *len)
{
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    uint8_t *buf = malloc((size_t)n);
    *len = fread(buf, 1, (size_t)n, f);
    fclose(f);
    return buf;
}

static void send_snap(void)
{
    size_t len = 0;
    uint8_t *jpeg = opt.snap ? read_file(opt.snap, &len) : NULL;
    if (!jpeg) {
        printf("[sim] no --snap JPEG to send\n");
        return;
    }
    charm_snap(jpeg, len);
    free(jpeg);
}

static void toggle_raise(void)
{
    raised = !raised;
    charm_input(raised ? CHARM_IN_RAISE : CHARM_IN_LOWER);
    printf("[sim] %s\n", raised ? "raised" : "lowered");
}

/* Keys are queued by an SDL event watch (LVGL's SDL driver owns the event
 * loop) and handled here, outside LVGL's own event processing. */
static SDL_Keycode keys[32];
static bool key_down[32];
static int n_keys;

static int key_watch(void *ctx, SDL_Event *e)
{
    if ((e->type == SDL_KEYDOWN && !e->key.repeat) || e->type == SDL_KEYUP) {
        if (n_keys < 32) {
            keys[n_keys] = e->key.keysym.sym;
            key_down[n_keys] = e->type == SDL_KEYDOWN;
            n_keys++;
        }
    }
    if (e->type == SDL_QUIT) quit = true;
    return 0;
}

static void handle_keys(void)
{
    for (int i = 0; i < n_keys; i++) {
        SDL_Keycode k = keys[i];
        bool down = key_down[i];
        if (k == SDLK_SPACE) charm_input(down ? CHARM_IN_PTT_DOWN : CHARM_IN_PTT_UP);
        if (!down) continue;
        switch (k) {
        case SDLK_r: toggle_raise(); break;
        case SDLK_d: charm_input(CHARM_IN_DND_TOGGLE); break;
        case SDLK_c: send_snap(); break;
        case SDLK_t: charm_text_turn(opt.say); break;
        case SDLK_1: charm_card_action(0); break;
        case SDLK_2: charm_card_action(1); break;
        case SDLK_ESCAPE: charm_input(CHARM_IN_BACK); break;
        case SDLK_q: quit = true; break;
        default: break;
        }
    }
    n_keys = 0;
}

/* ── Script ──────────────────────────────────────────────────────────────── */

static char *script_buf;
static char *script_next;
static uint32_t script_wait_until;
static uint32_t ptt_release_at;
static const char *script_until;
static uint32_t until_deadline;

static bool condition_met(const char *what)
{
    charm_status_t st = charm_status();
    if (strcmp(what, "online") == 0) return st.online;
    if (strcmp(what, "idle") == 0) return st.turn_state == 0;
    if (strcmp(what, "card") == 0) return st.cards > 0;
    if (strcmp(what, "nocard") == 0) return st.cards == 0;
    if (strcmp(what, "thinking") == 0) return st.turn_state == 2;
    if (strcmp(what, "speaking") == 0) return st.turn_state == 3;
    fprintf(stderr, "[sim] unknown until:%s\n", what);
    return true;
}

static void run_script(void)
{
    uint32_t t = SDL_GetTicks();
    if (ptt_release_at && t >= ptt_release_at) {
        ptt_release_at = 0;
        charm_input(CHARM_IN_PTT_UP);
    }
    if (script_until) {
        if (condition_met(script_until)) {
            script_until = NULL;
        } else if (t > until_deadline) {
            fprintf(stderr, "[sim] script: timed out waiting for %s\n", script_until);
            exit_code = 1;
            quit = true;
            return;
        } else {
            return;
        }
    }
    if (!script_next || t < script_wait_until || ptt_release_at) return;

    char *step = script_next;
    char *semi = strchr(step, ';');
    if (semi) {
        *semi = '\0';
        script_next = semi + 1;
    } else {
        script_next = NULL;
    }
    char *arg = strchr(step, ':');
    if (arg) *arg++ = '\0';
    printf("[sim] script: %s%s%s\n", step, arg ? " " : "", arg ? arg : "");

    if (strcmp(step, "wait") == 0) script_wait_until = t + (uint32_t)atoi(arg ? arg : "0");
    else if (strcmp(step, "until") == 0) {
        script_until = arg;
        until_deadline = t + 20000;
    } else if (strcmp(step, "raise") == 0) {
        if (!raised) toggle_raise();
    } else if (strcmp(step, "lower") == 0) {
        if (raised) toggle_raise();
    } else if (strcmp(step, "ptt") == 0) {
        charm_input(CHARM_IN_PTT_DOWN);
        ptt_release_at = t + (uint32_t)atoi(arg ? arg : "1000");
    } else if (strcmp(step, "say") == 0) charm_text_turn(arg ? arg : opt.say);
    else if (strcmp(step, "snap") == 0) send_snap();
    else if (strcmp(step, "action") == 0) charm_card_action(atoi(arg ? arg : "0"));
    else if (strcmp(step, "back") == 0) charm_input(CHARM_IN_BACK);
    else if (strcmp(step, "dnd") == 0) charm_input(CHARM_IN_DND_TOGGLE);
    else if (strcmp(step, "shot") == 0) screenshot(arg ? arg : "charm.bmp");
    else if (strcmp(step, "quit") == 0) quit = true;
    else fprintf(stderr, "[sim] unknown script step %s\n", step);
}

/* ── Main ────────────────────────────────────────────────────────────────── */

static void headless_flush(lv_display_t *disp, const lv_area_t *area, uint8_t *px)
{
    lv_display_flush_ready(disp);
}

static void usage(void)
{
    puts("charm-sim [--url ws://…] [--device-id ID] [--token T] [--mic-wav file.wav]\n"
         "          [--snap photo.jpg] [--say \"typed turn\"] [--headless] [--no-audio]\n"
         "          [--script \"until:online;raise;shot:a.bmp;ptt:1500;until:idle;quit\"]");
}

int main(int argc, char **argv)
{
    for (int i = 1; i < argc; i++) {
        const char *a = argv[i];
        const char *v = i + 1 < argc ? argv[i + 1] : NULL;
        if (strcmp(a, "--headless") == 0) opt.headless = true;
        else if (strcmp(a, "--no-audio") == 0) opt.no_audio = true;
        else if (strcmp(a, "--help") == 0 || strcmp(a, "-h") == 0) { usage(); return 0; }
        else if (v && strcmp(a, "--url") == 0) { opt.url = v; i++; }
        else if (v && strcmp(a, "--device-id") == 0) { opt.device_id = v; i++; }
        else if (v && strcmp(a, "--token") == 0) { opt.token = v; i++; }
        else if (v && strcmp(a, "--mic-wav") == 0) { opt.mic_wav = v; i++; }
        else if (v && strcmp(a, "--snap") == 0) { opt.snap = v; i++; }
        else if (v && strcmp(a, "--say") == 0) { opt.say = v; i++; }
        else if (v && strcmp(a, "--script") == 0) { opt.script = v; i++; }
        else { usage(); return 2; }
    }
    srand((unsigned)time(NULL));
    setvbuf(stdout, NULL, _IOLBF, 0);

    if (SDL_Init(SDL_INIT_TIMER | SDL_INIT_EVENTS) != 0) {
        fprintf(stderr, "SDL: %s\n", SDL_GetError());
        return 1;
    }
    audio_init(opt.mic_wav, opt.no_audio || opt.headless);

    lv_init();
    lv_tick_set_cb(SDL_GetTicks);

    if (opt.headless) {
        static uint8_t buf[CHARM_SCREEN_SIZE * 64 * 4];
        lv_display_t *disp = lv_display_create(CHARM_SCREEN_SIZE, CHARM_SCREEN_SIZE);
        lv_display_set_color_format(disp, LV_COLOR_FORMAT_XRGB8888);
        lv_display_set_buffers(disp, buf, NULL, sizeof buf, LV_DISPLAY_RENDER_MODE_PARTIAL);
        lv_display_set_flush_cb(disp, headless_flush);
    } else {
        lv_display_t *disp = lv_sdl_window_create(CHARM_SCREEN_SIZE, CHARM_SCREEN_SIZE);
        lv_sdl_window_set_title(disp, "charm");
        lv_sdl_mouse_create();
        SDL_AddEventWatch(key_watch, NULL);

        /* The panel's edge, so the round layout is visible on a square window. */
        lv_obj_t *bezel = lv_obj_create(lv_layer_top());
        lv_obj_remove_style_all(bezel);
        lv_obj_set_size(bezel, CHARM_SCREEN_SIZE, CHARM_SCREEN_SIZE);
        lv_obj_set_style_radius(bezel, LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_border_width(bezel, 1, 0);
        lv_obj_set_style_border_color(bezel, lv_color_hex(0x30303A), 0);
        lv_obj_remove_flag(bezel, LV_OBJ_FLAG_CLICKABLE);
    }

    charm_identity_t id = {.device_id = opt.device_id, .token = opt.token, .fw = "sim-0.1"};
    charm_init(&hal, &id);

    if (opt.script) {
        script_buf = strdup(opt.script);
        script_next = script_buf;
    } else {
        puts("SPACE talk · R raise · 1/2 card buttons · ESC back · D dnd · C photo · T typed turn · Q quit");
    }

    int16_t pcm[1600];
    while (!quit) {
        pump_network();
        size_t n;
        while ((n = audio_mic_read(pcm, sizeof pcm / sizeof pcm[0])) > 0) charm_mic_pcm(pcm, n);
        if (audio_play_finished()) charm_playback_done();
        if (opt.headless) SDL_PumpEvents();
        handle_keys();
        run_script();
        uint32_t idle = lv_timer_handler();
        charm_tick();
        SDL_Delay(idle < 5 ? idle : 5);
    }

    if (ws) ws_close(ws);
    free(script_buf);
    SDL_Quit();
    return exit_code;
}
