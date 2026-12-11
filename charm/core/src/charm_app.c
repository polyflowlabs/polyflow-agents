/*
 * The state machine: connection, turns, the card queue, and what is on screen.
 * See docs/charm.md §4 for the protocol and §5.4 for why "raised" matters.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "cJSON.h"
#include "charm.h"
#include "charm_internal.h"

#define PING_EVERY_MS 20000
#define PTT_CHUNK_BYTES 3200   /* 100 ms of 16 kHz mono s16 */
#define LIT_AFTER_ACTIVITY_MS 8000
#define ANSWER_HOLD_MS 10000
#define SNAP_CHUNK_BYTES 8192

typedef enum { VIEW_FACE, VIEW_TURN, VIEW_CARD } view_t;

static struct {
    const charm_hal_t *hal;
    charm_identity_t id;

    bool online;      /* socket open and welcomed */
    bool socket_up;
    bool raised;
    bool dnd;
    long clock_offset; /* server_time - time(NULL), when the RTC is unset */

    turn_state_t turn;
    char heard[200];
    char status[96];
    char reply[640];
    bool ptt_active;
    bool ptt_from_touch;
    uint32_t ptt_started;
    uint8_t ptt_buf[1 + PTT_CHUNK_BYTES];
    size_t ptt_fill;
    int level;

    bool playing;
    uint32_t answer_since;

    charm_card_t cards[CHARM_MAX_CARDS];
    int n_cards;
    int shown; /* index of the card on screen */

    view_t view;
    uint32_t last_ping;
    uint32_t last_activity;
    uint32_t last_face_update;
    bool lit;
} s;

static void logf_(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

#include <stdarg.h>
static void logf_(const char *fmt, ...)
{
    if (!s.hal || !s.hal->log) return;
    char line[256];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(line, sizeof line, fmt, ap);
    va_end(ap);
    s.hal->log(line);
}

static uint32_t now_ms(void) { return s.hal->millis(); }

static void copy(char *dst, size_t cap, const char *src)
{
    if (!src) src = "";
    snprintf(dst, cap, "%s", src);
}

static const char *jstr(const cJSON *obj, const char *key)
{
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(obj, key);
    return cJSON_IsString(item) ? item->valuestring : NULL;
}

/* ── Sending ─────────────────────────────────────────────────────────────── */

static void send_json(cJSON *frame)
{
    char *text = cJSON_PrintUnformatted(frame);
    if (text) {
        if (s.socket_up) s.hal->send_text(text);
        cJSON_free(text);
    }
    cJSON_Delete(frame);
}

static cJSON *frame(const char *type)
{
    cJSON *f = cJSON_CreateObject();
    cJSON_AddStringToObject(f, "type", type);
    return f;
}

static void send_simple(const char *type)
{
    send_json(frame(type));
}

static void send_state(void)
{
    cJSON *f = frame("state");
    cJSON_AddBoolToObject(f, "raised", s.raised);
    cJSON_AddBoolToObject(f, "dnd", s.dnd);
    int battery = s.hal->battery_percent ? s.hal->battery_percent() : -1;
    if (battery >= 0) cJSON_AddNumberToObject(f, "battery", battery);
    cJSON_AddBoolToObject(f, "charging", s.hal->is_charging ? s.hal->is_charging() : false);
    send_json(f);
}

static void send_hello(void)
{
    cJSON *f = frame("hello");
    cJSON_AddNumberToObject(f, "v", CHARM_PROTO_VERSION);
    cJSON_AddStringToObject(f, "device_id", s.id.device_id ? s.id.device_id : "");
    cJSON_AddStringToObject(f, "token", s.id.token ? s.id.token : "");
    cJSON_AddStringToObject(f, "fw", s.id.fw ? s.id.fw : "");
    int battery = s.hal->battery_percent ? s.hal->battery_percent() : -1;
    if (battery >= 0) cJSON_AddNumberToObject(f, "battery", battery);
    cJSON_AddBoolToObject(f, "charging", s.hal->is_charging ? s.hal->is_charging() : false);
    send_json(f);
}

/* ── Screen ──────────────────────────────────────────────────────────────── */

static void touch_activity(void)
{
    s.last_activity = now_ms();
}

static void update_lit(void)
{
    bool lit = s.raised || s.turn != TURN_IDLE || s.view != VIEW_FACE
               || (now_ms() - s.last_activity) < LIT_AFTER_ACTIVITY_MS;
    if (lit != s.lit) {
        s.lit = lit;
        ui_set_lit(lit);
    }
}

static void refresh_face(void)
{
    time_t t = time(NULL) + s.clock_offset;
    struct tm local;
#if defined(_WIN32)
    localtime_s(&local, &t);
#else
    localtime_r(&t, &local);
#endif
    char clock[8], date[32], status[64];
    strftime(clock, sizeof clock, "%H:%M", &local);
    strftime(date, sizeof date, "%a %d %b", &local);

    int battery = s.hal->battery_percent ? s.hal->battery_percent() : -1;
    char batt[16] = "";
    if (battery >= 0) snprintf(batt, sizeof batt, " - %d%%", battery);
    snprintf(status, sizeof status, "%s%s%s", s.online ? "online" : (s.socket_up ? "connecting" : "offline"),
             s.dnd ? " - dnd" : "", batt);
    ui_update_face(clock, date, status, s.n_cards);
}

static void mark_seen(charm_card_t *card)
{
    if (card->seen_sent || !s.lit || !s.online) return;
    card->seen_sent = true;
    cJSON *f = frame("card.seen");
    cJSON *ids = cJSON_AddArrayToObject(f, "ids");
    cJSON_AddItemToArray(ids, cJSON_CreateString(card->id));
    send_json(f);
}

static void show_card(int index)
{
    if (index < 0 || index >= s.n_cards) return;
    s.shown = index;
    s.view = VIEW_CARD;
    ui_show_card(&s.cards[index], index, s.n_cards);
    update_lit();
    mark_seen(&s.cards[index]);
}

static void show_face(void)
{
    s.view = VIEW_FACE;
    ui_show_face();
    refresh_face();
}

static void show_turn(void)
{
    s.view = VIEW_TURN;
    ui_show_turn(s.turn, s.heard, s.status, s.reply);
}

/* What should be on screen when nothing is happening. */
static void settle(void)
{
    if (s.turn != TURN_IDLE) {
        show_turn();
    } else if (s.n_cards > 0 && (s.raised || strcmp(s.cards[0].urgency, "now") == 0)) {
        show_card(0);
    } else {
        show_face();
    }
}

/* ── Cards ───────────────────────────────────────────────────────────────── */

static int find_card(const char *id)
{
    for (int i = 0; i < s.n_cards; i++)
        if (strcmp(s.cards[i].id, id) == 0) return i;
    return -1;
}

static void remove_card(int index)
{
    if (index < 0 || index >= s.n_cards) return;
    memmove(&s.cards[index], &s.cards[index + 1], (size_t)(s.n_cards - index - 1) * sizeof(charm_card_t));
    s.n_cards--;
}

static void on_card(const cJSON *f)
{
    const char *id = jstr(f, "id");
    if (!id || find_card(id) >= 0) return;

    charm_card_t card = {0};
    copy(card.id, sizeof card.id, id);
    copy(card.kind, sizeof card.kind, jstr(f, "kind") ? jstr(f, "kind") : "proposal");
    copy(card.urgency, sizeof card.urgency, jstr(f, "urgency") ? jstr(f, "urgency") : "glance");
    copy(card.title, sizeof card.title, jstr(f, "title"));
    copy(card.body, sizeof card.body, jstr(f, "body"));
    const cJSON *actions = cJSON_GetObjectItemCaseSensitive(f, "actions");
    const cJSON *a;
    cJSON_ArrayForEach(a, actions)
    {
        if (card.n_actions < 2 && cJSON_IsString(a)) copy(card.actions[card.n_actions++], sizeof card.actions[0], a->valuestring);
    }

    bool urgent = strcmp(card.urgency, "now") == 0;

    if (s.n_cards == CHARM_MAX_CARDS) remove_card(CHARM_MAX_CARDS - 1);
    /* `now` cards go to the front; the rest queue in arrival order. */
    int at = urgent ? 0 : s.n_cards;
    memmove(&s.cards[at + 1], &s.cards[at], (size_t)(s.n_cards - at) * sizeof(charm_card_t));
    s.cards[at] = card;
    s.n_cards++;

    logf_("card %s [%s/%s] %s", card.id, card.kind, card.urgency, card.title);

    if (urgent) {
        if (s.hal->haptic) s.hal->haptic(CHARM_HAPTIC_ALERT);
        touch_activity();
        /* Never yank the screen out from under someone mid-sentence. */
        if (!s.ptt_active && s.turn != TURN_LISTENING) show_card(0);
    } else if (s.view == VIEW_FACE && s.raised) {
        show_card(0);
    } else if (s.view == VIEW_FACE) {
        refresh_face();
    }
}

static void on_card_revoke(const char *id)
{
    int index = find_card(id);
    if (index < 0) return;
    bool was_shown = s.view == VIEW_CARD && s.shown == index;
    remove_card(index);
    if (was_shown) settle();
    else if (s.view == VIEW_FACE) refresh_face();
}

void app_card_action(int action_index)
{
    if (s.view != VIEW_CARD || s.shown >= s.n_cards) return;
    charm_card_t *card = &s.cards[s.shown];
    const char *action = action_index >= 0 && action_index < card->n_actions ? card->actions[action_index] : "dismiss";

    cJSON *f = frame("card.action");
    cJSON_AddStringToObject(f, "id", card->id);
    cJSON_AddStringToObject(f, "action", action);
    send_json(f);
    if (s.hal->haptic) s.hal->haptic(CHARM_HAPTIC_TAP);

    bool follow_up = strcmp(action, "more") == 0;
    remove_card(s.shown);
    touch_activity();

    if (follow_up) {
        /* The next thing said is about this card (or answers its question). */
        copy(s.status, sizeof s.status, "Hold to talk about it");
        s.view = VIEW_FACE;
        ui_show_face();
        refresh_face();
        ui_toast("Hold to reply");
        return;
    }
    settle();
}

void charm_card_action(int index)
{
    app_card_action(index);
    update_lit();
}

void app_dismiss(void)
{
    touch_activity();
    if (s.view == VIEW_CARD) {
        app_card_action(-1);
        return;
    }
    if (s.view == VIEW_TURN && s.turn != TURN_LISTENING) {
        if (s.playing) {
            send_simple("say.stop");
            if (s.hal->play_stop) s.hal->play_stop();
            s.playing = false;
        }
        s.turn = TURN_IDLE;
        settle();
    }
}

void app_face_tap(void)
{
    touch_activity();
    if (s.n_cards > 0) show_card(0);
}

/* ── Turns ───────────────────────────────────────────────────────────────── */

static void flush_ptt(void)
{
    if (s.ptt_fill == 0) return;
    s.ptt_buf[0] = CHARM_BIN_PTT_AUDIO;
    s.hal->send_binary(s.ptt_buf, 1 + s.ptt_fill);
    s.ptt_fill = 0;
}

static void ptt_start(bool from_touch)
{
    if (s.ptt_active) return;
    if (!s.online) {
        ui_toast("Not connected");
        return;
    }
    if (s.playing) {
        send_simple("say.stop");
        if (s.hal->play_stop) s.hal->play_stop();
        s.playing = false;
    }
    if (!s.hal->mic_start || !s.hal->mic_start()) {
        ui_toast("Microphone unavailable");
        return;
    }
    cJSON *f = frame("ptt.start");
    cJSON_AddNumberToObject(f, "sample_rate", CHARM_PTT_SAMPLE_RATE);
    send_json(f);

    s.ptt_active = true;
    s.ptt_from_touch = from_touch;
    s.ptt_started = now_ms();
    s.ptt_fill = 0;
    s.turn = TURN_LISTENING;
    s.heard[0] = s.reply[0] = s.status[0] = '\0';
    if (s.hal->haptic) s.hal->haptic(CHARM_HAPTIC_DOUBLE);
    touch_activity();
    show_turn();
    update_lit();
}

static void ptt_stop(bool cancel)
{
    if (!s.ptt_active) return;
    s.ptt_active = false;
    if (s.hal->mic_stop) s.hal->mic_stop();
    if (cancel) {
        s.ptt_fill = 0;
        send_simple("ptt.cancel");
        s.turn = TURN_IDLE;
        settle();
        return;
    }
    flush_ptt();
    send_simple("ptt.end");
    s.turn = TURN_THINKING;
    show_turn();
}

void app_touch_ptt(bool down)
{
    if (down) ptt_start(true);
    else if (s.ptt_from_touch) ptt_stop(false);
}

void charm_mic_pcm(const int16_t *samples, size_t count)
{
    if (!s.ptt_active) return;
    const uint8_t *bytes = (const uint8_t *)samples;
    size_t len = count * 2;
    long peak = 0;
    for (size_t i = 0; i < count; i++) {
        long v = labs((long)samples[i]);
        if (v > peak) peak = v;
    }
    s.level = (int)(peak * 100 / 32768);
    ui_set_level(s.level);

    while (len > 0) {
        size_t room = PTT_CHUNK_BYTES - s.ptt_fill;
        size_t take = len < room ? len : room;
        memcpy(s.ptt_buf + 1 + s.ptt_fill, bytes, take);
        s.ptt_fill += take;
        bytes += take;
        len -= take;
        if (s.ptt_fill == PTT_CHUNK_BYTES) flush_ptt();
    }
}

static void on_turn(const cJSON *f)
{
    const char *state = jstr(f, "state");
    const char *text = jstr(f, "text");
    const char *heard = jstr(f, "heard");
    const char *status = jstr(f, "status");
    if (!state) return;

    if (heard) copy(s.heard, sizeof s.heard, heard);
    if (status) copy(s.status, sizeof s.status, status);

    if (strcmp(state, "listening") == 0) {
        s.turn = TURN_LISTENING;
    } else if (strcmp(state, "thinking") == 0) {
        if (s.ptt_active) return; /* still talking; the bridge is just ahead of us */
        s.turn = TURN_THINKING;
    } else if (strcmp(state, "speaking") == 0) {
        s.turn = TURN_SPEAKING;
        copy(s.reply, sizeof s.reply, text);
        s.answer_since = now_ms();
        s.status[0] = '\0';
    } else if (strcmp(state, "error") == 0) {
        s.turn = TURN_ERROR;
        copy(s.reply, sizeof s.reply, text ? text : "Something went wrong.");
        s.answer_since = now_ms();
    } else if (strcmp(state, "done") == 0) {
        if (s.turn == TURN_SPEAKING || s.turn == TURN_ERROR) {
            /* Keep the answer up for a moment; charm_tick settles it. */
            if (text && *text && s.reply[0] == '\0') copy(s.reply, sizeof s.reply, text);
            s.answer_since = now_ms();
            return;
        }
        s.turn = TURN_IDLE;
        if (text && *text) ui_toast(text);
        settle();
        return;
    }
    touch_activity();
    if (s.view == VIEW_TURN || s.view == VIEW_FACE) show_turn();
}

void charm_text_turn(const char *text)
{
    if (!s.online || !text || !*text) return;
    cJSON *f = frame("text");
    cJSON_AddStringToObject(f, "text", text);
    send_json(f);
    s.turn = TURN_THINKING;
    copy(s.heard, sizeof s.heard, text);
    s.reply[0] = s.status[0] = '\0';
    touch_activity();
    show_turn();
}

void charm_snap(const uint8_t *jpeg, size_t len)
{
    if (!s.online || !jpeg || len == 0) return;
    send_simple("snap.start");
    uint8_t chunk[1 + SNAP_CHUNK_BYTES];
    chunk[0] = CHARM_BIN_SNAP_JPEG;
    for (size_t off = 0; off < len; off += SNAP_CHUNK_BYTES) {
        size_t n = len - off < SNAP_CHUNK_BYTES ? len - off : SNAP_CHUNK_BYTES;
        memcpy(chunk + 1, jpeg + off, n);
        s.hal->send_binary(chunk, 1 + n);
    }
    send_simple("snap.end");
    if (s.hal->haptic) s.hal->haptic(CHARM_HAPTIC_TAP);
    ui_toast("Photo ready - hold to ask");
    touch_activity();
}

void charm_playback_done(void)
{
    s.playing = false;
}

/* ── Network ─────────────────────────────────────────────────────────────── */

void charm_net_up(void)
{
    s.socket_up = true;
    s.online = false;
    send_hello();
    refresh_face();
}

void charm_net_down(void)
{
    bool was = s.socket_up;
    s.socket_up = false;
    s.online = false;
    if (s.ptt_active) {
        s.ptt_active = false;
        if (s.hal->mic_stop) s.hal->mic_stop();
    }
    if (s.turn != TURN_IDLE) {
        s.turn = TURN_IDLE;
        settle();
    }
    if (was) logf_("disconnected");
    refresh_face();
}

void charm_net_text(const char *text, size_t len)
{
    cJSON *f = cJSON_ParseWithLength(text, len);
    if (!f) {
        logf_("bad frame from bridge");
        return;
    }
    const char *type = jstr(f, "type");
    if (!type) type = "";

    if (strcmp(type, "welcome") == 0) {
        s.online = true;
        const cJSON *server_time = cJSON_GetObjectItemCaseSensitive(f, "server_time");
        if (cJSON_IsNumber(server_time)) {
            long skew = (long)server_time->valuedouble - (long)time(NULL);
            /* Only trust the bridge's clock when ours is clearly unset. */
            s.clock_offset = labs(skew) > 120 ? skew : 0;
        }
        const char *accent = jstr(f, "accent");
        if (accent && accent[0] == '#') ui_set_accent(lv_color_hex((uint32_t)strtoul(accent + 1, NULL, 16)));
        logf_("welcomed as %s", jstr(f, "device_id") ? jstr(f, "device_id") : "?");
        send_state();
        refresh_face();
    } else if (strcmp(type, "card") == 0) {
        on_card(f);
    } else if (strcmp(type, "card.revoke") == 0) {
        if (jstr(f, "id")) on_card_revoke(jstr(f, "id"));
    } else if (strcmp(type, "turn") == 0) {
        on_turn(f);
    } else if (strcmp(type, "say.start") == 0) {
        const cJSON *bytes = cJSON_GetObjectItemCaseSensitive(f, "bytes");
        s.playing = true;
        if (s.hal->play_begin)
            s.hal->play_begin(jstr(f, "mime") ? jstr(f, "mime") : "audio/wav", cJSON_IsNumber(bytes) ? (size_t)bytes->valuedouble : 0);
    } else if (strcmp(type, "say.end") == 0) {
        if (s.hal->play_end) s.hal->play_end();
    } else if (strcmp(type, "snap.ok") == 0 || strcmp(type, "pong") == 0) {
        /* nothing to do */
    } else if (strcmp(type, "error") == 0) {
        const char *message = jstr(f, "message");
        logf_("bridge error: %s", message ? message : "?");
        if (message) ui_toast(message);
    }
    cJSON_Delete(f);
}

void charm_net_binary(const uint8_t *data, size_t len)
{
    if (len < 1) return;
    if (data[0] == CHARM_BIN_SAY_AUDIO && s.playing && s.hal->play_data) s.hal->play_data(data + 1, len - 1);
}

/* ── Inputs ──────────────────────────────────────────────────────────────── */

void charm_input(charm_input_t input)
{
    switch (input) {
    case CHARM_IN_PTT_DOWN: ptt_start(false); break;
    case CHARM_IN_PTT_UP: if (!s.ptt_from_touch) ptt_stop(false); break;
    case CHARM_IN_PTT_CANCEL: ptt_stop(true); break;
    case CHARM_IN_RAISE:
        if (!s.raised) {
            s.raised = true;
            touch_activity();
            send_state();
            if (s.view == VIEW_FACE && s.n_cards > 0) show_card(0);
            else if (s.view == VIEW_CARD) mark_seen(&s.cards[s.shown]);
        }
        break;
    case CHARM_IN_LOWER:
        if (s.raised) {
            s.raised = false;
            send_state();
            if (s.view == VIEW_CARD) show_face();
        }
        break;
    case CHARM_IN_DND_TOGGLE:
        s.dnd = !s.dnd;
        send_state();
        ui_toast(s.dnd ? "Do not disturb" : "Notifications on");
        refresh_face();
        break;
    case CHARM_IN_BACK: app_dismiss(); break;
    }
    update_lit();
}

/* ── Lifecycle ───────────────────────────────────────────────────────────── */

void charm_init(const charm_hal_t *hal, const charm_identity_t *id)
{
    memset(&s, 0, sizeof s);
    s.hal = hal;
    s.id = *id;
    s.lit = true;
    s.last_activity = hal->millis();
    ui_init();
    show_face();
}

void charm_tick(void)
{
    uint32_t t = now_ms();

    if (s.ptt_active && t - s.ptt_started > CHARM_PTT_MAX_MS) ptt_stop(false);

    if (s.socket_up && t - s.last_ping > PING_EVERY_MS) {
        s.last_ping = t;
        cJSON *f = frame("ping");
        cJSON_AddNumberToObject(f, "t", t);
        send_json(f);
    }

    if ((s.turn == TURN_SPEAKING || s.turn == TURN_ERROR) && !s.playing && t - s.answer_since > ANSWER_HOLD_MS) {
        s.turn = TURN_IDLE;
        settle();
    }

    if (s.view == VIEW_FACE && t - s.last_face_update > 1000) {
        s.last_face_update = t;
        refresh_face();
    }

    update_lit();
}

charm_status_t charm_status(void)
{
    charm_status_t st = {
        .online = s.online,
        .raised = s.raised,
        .dnd = s.dnd,
        .turn_state = (int)s.turn,
        .cards = s.n_cards,
        .last_reply = s.reply,
    };
    return st;
}
