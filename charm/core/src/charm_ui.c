/*
 * The screens (docs/charm.md §6). 466 × 466, round, mostly black for the
 * AMOLED: black pixels are off, so the UI is lit only where it says something.
 * Everything sits inside the inscribed circle; the corners do not exist.
 *
 * The "orb" is the character's placeholder. A frame-based character
 * (Blender-rendered loops, played with lv_animimg) replaces it per turn state
 * without touching anything else.
 */
#include <stdio.h>
#include <string.h>

#include "charm.h"
#include "charm_internal.h"

#define S CHARM_SCREEN_SIZE
#define SAFE_W 340 /* text width that stays inside the circle near the middle */

static lv_color_t accent;

static lv_obj_t *root;
static lv_obj_t *face, *turn, *card;
static lv_obj_t *dim;
static lv_obj_t *toast;
static lv_timer_t *toast_timer;

/* face */
static lv_obj_t *f_clock, *f_date, *f_status, *f_dots, *f_hint, *f_touch;
/* turn */
static lv_obj_t *t_orb, *t_spinner, *t_heard, *t_status, *t_reply;
/* card */
static lv_obj_t *c_chip, *c_title, *c_body, *c_btn[2], *c_btn_label[2], *c_count;

static const lv_font_t *font_huge(void) { return &lv_font_montserrat_48; }
static const lv_font_t *font_large(void) { return &lv_font_montserrat_24; }
static const lv_font_t *font_body(void) { return &lv_font_montserrat_20; }
static const lv_font_t *font_small(void) { return &lv_font_montserrat_16; }

static lv_obj_t *plain(lv_obj_t *parent)
{
    lv_obj_t *o = lv_obj_create(parent);
    lv_obj_remove_style_all(o);
    lv_obj_remove_flag(o, LV_OBJ_FLAG_SCROLLABLE);
    return o;
}

static lv_obj_t *label(lv_obj_t *parent, const lv_font_t *font, lv_color_t color, int width)
{
    lv_obj_t *l = lv_label_create(parent);
    lv_obj_set_style_text_font(l, font, 0);
    lv_obj_set_style_text_color(l, color, 0);
    lv_obj_set_style_text_align(l, LV_TEXT_ALIGN_CENTER, 0);
    if (width > 0) {
        lv_obj_set_width(l, width);
        lv_label_set_long_mode(l, LV_LABEL_LONG_WRAP);
    }
    lv_label_set_text(l, "");
    return l;
}

static void show_only(lv_obj_t *which)
{
    lv_obj_t *all[] = {face, turn, card};
    for (size_t i = 0; i < sizeof all / sizeof all[0]; i++) {
        if (all[i] == which) lv_obj_remove_flag(all[i], LV_OBJ_FLAG_HIDDEN);
        else lv_obj_add_flag(all[i], LV_OBJ_FLAG_HIDDEN);
    }
}

/* ── Orb animation ───────────────────────────────────────────────────────── */

static void orb_size_cb(void *obj, int32_t v)
{
    lv_obj_set_size(obj, v, v);
}

static void orb_opa_cb(void *obj, int32_t v)
{
    lv_obj_set_style_bg_opa(obj, (lv_opa_t)v, 0);
}

static void orb_animate(turn_state_t state)
{
    lv_anim_delete(t_orb, orb_size_cb);
    lv_anim_delete(t_orb, orb_opa_cb);

    lv_anim_t a;
    lv_anim_init(&a);
    lv_anim_set_var(&a, t_orb);
    lv_anim_set_repeat_count(&a, LV_ANIM_REPEAT_INFINITE);
    lv_anim_set_path_cb(&a, lv_anim_path_ease_in_out);

    switch (state) {
    case TURN_LISTENING: /* breathing, driven further by the mic level */
        lv_anim_set_exec_cb(&a, orb_size_cb);
        lv_anim_set_values(&a, 120, 140);
        lv_anim_set_duration(&a, 700);
        lv_anim_set_playback_duration(&a, 700);
        lv_anim_start(&a);
        lv_obj_set_style_bg_opa(t_orb, LV_OPA_COVER, 0);
        break;
    case TURN_THINKING: /* slow fade while the spinner turns */
        lv_obj_set_size(t_orb, 96, 96);
        lv_anim_set_exec_cb(&a, orb_opa_cb);
        lv_anim_set_values(&a, LV_OPA_40, LV_OPA_90);
        lv_anim_set_duration(&a, 900);
        lv_anim_set_playback_duration(&a, 900);
        lv_anim_start(&a);
        break;
    case TURN_SPEAKING:
        lv_anim_set_exec_cb(&a, orb_size_cb);
        lv_anim_set_values(&a, 64, 76);
        lv_anim_set_duration(&a, 260);
        lv_anim_set_playback_duration(&a, 260);
        lv_anim_start(&a);
        lv_obj_set_style_bg_opa(t_orb, LV_OPA_COVER, 0);
        break;
    default:
        lv_obj_set_size(t_orb, 64, 64);
        lv_obj_set_style_bg_opa(t_orb, LV_OPA_COVER, 0);
        break;
    }
}

/* ── Events ──────────────────────────────────────────────────────────────── */

static void face_touch_cb(lv_event_t *e)
{
    switch (lv_event_get_code(e)) {
    case LV_EVENT_LONG_PRESSED: app_touch_ptt(true); break;
    case LV_EVENT_RELEASED:
    case LV_EVENT_PRESS_LOST: app_touch_ptt(false); break;
    case LV_EVENT_SHORT_CLICKED: app_face_tap(); break;
    default: break;
    }
}

static void turn_touch_cb(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    if (code == LV_EVENT_SHORT_CLICKED) app_dismiss();
    else if (code == LV_EVENT_LONG_PRESSED) app_touch_ptt(true);
    else if (code == LV_EVENT_RELEASED || code == LV_EVENT_PRESS_LOST) app_touch_ptt(false);
}

static void card_btn_cb(lv_event_t *e)
{
    app_card_action((int)(intptr_t)lv_event_get_user_data(e));
}

static void card_gesture_cb(lv_event_t *e)
{
    if (lv_event_get_code(e) != LV_EVENT_GESTURE) return;
    lv_dir_t dir = lv_indev_get_gesture_dir(lv_indev_active());
    if (dir == LV_DIR_LEFT || dir == LV_DIR_RIGHT) app_dismiss();
}

static void toast_hide_cb(lv_timer_t *timer)
{
    (void)timer; /* a one-shot timer deletes itself after this returns */
    lv_obj_add_flag(toast, LV_OBJ_FLAG_HIDDEN);
    toast_timer = NULL;
}

/* ── Build ───────────────────────────────────────────────────────────────── */

static void build_face(void)
{
    face = plain(root);
    lv_obj_set_size(face, S, S);

    f_touch = plain(face);
    lv_obj_set_size(f_touch, S, S);
    lv_obj_add_flag(f_touch, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(f_touch, face_touch_cb, LV_EVENT_ALL, NULL);

    f_status = label(face, font_small(), lv_color_hex(0x8A8A99), 260);
    lv_obj_align(f_status, LV_ALIGN_TOP_MID, 0, 70);

    f_clock = label(face, font_huge(), lv_color_white(), 0);
    lv_obj_align(f_clock, LV_ALIGN_CENTER, 0, -30);

    f_date = label(face, font_body(), lv_color_hex(0xB8B8C6), 0);
    lv_obj_align(f_date, LV_ALIGN_CENTER, 0, 22);

    f_dots = label(face, font_body(), accent, 300);
    lv_obj_align(f_dots, LV_ALIGN_CENTER, 0, 70);

    f_hint = label(face, font_small(), lv_color_hex(0x5A5A66), 240);
    lv_label_set_text(f_hint, "hold to talk");
    lv_obj_align(f_hint, LV_ALIGN_BOTTOM_MID, 0, -70);

    lv_obj_add_flag(f_status, LV_OBJ_FLAG_EVENT_BUBBLE);
}

static void build_turn(void)
{
    turn = plain(root);
    lv_obj_set_size(turn, S, S);
    lv_obj_add_flag(turn, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(turn, turn_touch_cb, LV_EVENT_ALL, NULL);

    t_orb = plain(turn);
    lv_obj_set_size(t_orb, 64, 64);
    lv_obj_set_style_radius(t_orb, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(t_orb, accent, 0);
    lv_obj_set_style_bg_opa(t_orb, LV_OPA_COVER, 0);
    lv_obj_set_style_shadow_color(t_orb, accent, 0);
    lv_obj_set_style_shadow_width(t_orb, 40, 0);
    lv_obj_set_style_shadow_opa(t_orb, LV_OPA_60, 0);
    lv_obj_align(t_orb, LV_ALIGN_TOP_MID, 0, 70);
    lv_obj_remove_flag(t_orb, LV_OBJ_FLAG_CLICKABLE);

    t_spinner = lv_spinner_create(turn);
    lv_spinner_set_anim_params(t_spinner, 1000, 60);
    lv_obj_set_size(t_spinner, 132, 132);
    lv_obj_align(t_spinner, LV_ALIGN_TOP_MID, 0, 52);
    lv_obj_set_style_arc_color(t_spinner, accent, LV_PART_INDICATOR);
    lv_obj_set_style_arc_width(t_spinner, 4, LV_PART_INDICATOR);
    lv_obj_set_style_arc_opa(t_spinner, LV_OPA_TRANSP, LV_PART_MAIN);
    lv_obj_remove_flag(t_spinner, LV_OBJ_FLAG_CLICKABLE);

    t_heard = label(turn, font_small(), lv_color_hex(0x9A9AAA), SAFE_W);
    lv_obj_align(t_heard, LV_ALIGN_TOP_MID, 0, 168);

    t_status = label(turn, font_small(), accent, SAFE_W);
    lv_obj_align(t_status, LV_ALIGN_CENTER, 0, 18);

    t_reply = label(turn, font_body(), lv_color_white(), SAFE_W);
    lv_obj_set_style_text_line_space(t_reply, 4, 0);
    lv_obj_align(t_reply, LV_ALIGN_TOP_MID, 0, 206);
    lv_label_set_long_mode(t_reply, LV_LABEL_LONG_DOT);
    lv_obj_set_height(t_reply, 170);
}

static void build_card(void)
{
    card = plain(root);
    lv_obj_set_size(card, S, S);
    lv_obj_add_flag(card, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(card, card_gesture_cb, LV_EVENT_GESTURE, NULL);

    c_chip = label(card, font_small(), accent, 0);
    lv_obj_align(c_chip, LV_ALIGN_TOP_MID, 0, 64);

    c_title = label(card, font_large(), lv_color_white(), 320);
    lv_obj_align(c_title, LV_ALIGN_TOP_MID, 0, 104);

    c_body = label(card, font_body(), lv_color_hex(0xC8C8D4), SAFE_W);
    lv_obj_set_style_text_line_space(c_body, 4, 0);
    lv_label_set_long_mode(c_body, LV_LABEL_LONG_DOT);
    lv_obj_set_height(c_body, 120);
    lv_obj_align(c_body, LV_ALIGN_TOP_MID, 0, 176);

    for (int i = 0; i < 2; i++) {
        c_btn[i] = lv_button_create(card);
        lv_obj_set_size(c_btn[i], 132, 56);
        lv_obj_set_style_radius(c_btn[i], 28, 0);
        lv_obj_set_style_shadow_width(c_btn[i], 0, 0);
        lv_obj_add_event_cb(c_btn[i], card_btn_cb, LV_EVENT_CLICKED, (void *)(intptr_t)i);
        c_btn_label[i] = label(c_btn[i], font_body(), lv_color_white(), 0);
        lv_obj_center(c_btn_label[i]);
    }

    c_count = label(card, font_small(), lv_color_hex(0x5A5A66), 0);
    lv_obj_align(c_count, LV_ALIGN_BOTTOM_MID, 0, -34);
}

void ui_init(void)
{
    accent = lv_color_hex(0x7C5CFF);

    lv_obj_t *screen = lv_screen_active();
    lv_obj_set_style_bg_color(screen, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(screen, LV_OPA_COVER, 0);
    lv_obj_remove_flag(screen, LV_OBJ_FLAG_SCROLLABLE);

    root = plain(screen);
    lv_obj_set_size(root, S, S);
    lv_obj_center(root);

    build_face();
    build_turn();
    build_card();

    toast = label(root, font_small(), lv_color_white(), 280);
    lv_obj_set_style_bg_color(toast, lv_color_hex(0x26262E), 0);
    lv_obj_set_style_bg_opa(toast, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(toast, 18, 0);
    lv_obj_set_style_pad_all(toast, 10, 0);
    lv_obj_align(toast, LV_ALIGN_BOTTOM_MID, 0, -110);
    lv_obj_add_flag(toast, LV_OBJ_FLAG_HIDDEN);

    /* The display "off": a black veil, so the sim shows what the AMOLED would. */
    dim = plain(screen);
    lv_obj_set_size(dim, S, S);
    lv_obj_set_style_bg_color(dim, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(dim, LV_OPA_70, 0);
    lv_obj_add_flag(dim, LV_OBJ_FLAG_HIDDEN);

    show_only(face);
}

void ui_set_accent(lv_color_t color)
{
    accent = color;
    lv_obj_set_style_bg_color(t_orb, color, 0);
    lv_obj_set_style_shadow_color(t_orb, color, 0);
    lv_obj_set_style_arc_color(t_spinner, color, LV_PART_INDICATOR);
    lv_obj_set_style_text_color(t_status, color, 0);
    lv_obj_set_style_text_color(f_dots, color, 0);
}

void ui_show_face(void)
{
    show_only(face);
}

void ui_update_face(const char *clock, const char *date, const char *status, int queued)
{
    lv_label_set_text(f_clock, clock);
    lv_label_set_text(f_date, date);
    lv_label_set_text(f_status, status);

    char dots[64] = "";
    if (queued > 0) {
        size_t n = 0;
        for (int i = 0; i < queued && i < 6; i++) n += (size_t)snprintf(dots + n, sizeof dots - n, i ? " %s" : "%s", LV_SYMBOL_BULLET);
        if (queued > 6) snprintf(dots + n, sizeof dots - n, " +%d", queued - 6);
    }
    lv_label_set_text(f_dots, dots);
}

void ui_show_turn(turn_state_t state, const char *heard, const char *status, const char *reply)
{
    show_only(turn);

    bool thinking = state == TURN_THINKING;
    if (thinking) lv_obj_remove_flag(t_spinner, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(t_spinner, LV_OBJ_FLAG_HIDDEN);

    const char *heading = state == TURN_LISTENING ? "Listening..." : "";
    if (state == TURN_LISTENING) {
        lv_label_set_text(t_heard, heading);
        lv_label_set_text(t_status, "release to send");
        lv_label_set_text(t_reply, "");
    } else {
        char quoted[220];
        snprintf(quoted, sizeof quoted, heard && *heard ? "\"%s\"" : "%s", heard ? heard : "");
        lv_label_set_text(t_heard, quoted);
        lv_label_set_text(t_status, thinking ? (status && *status ? status : "Thinking...") : "");
        lv_label_set_text(t_reply, reply ? reply : "");
    }

    lv_obj_set_style_text_color(t_reply, state == TURN_ERROR ? lv_color_hex(0xFF7A7A) : lv_color_white(), 0);
    orb_animate(state);
}

void ui_set_level(int percent)
{
    /* The mic level nudges the breathing orb: you can see it hears you. */
    int size = 120 + percent * 50 / 100;
    if (!lv_obj_has_flag(turn, LV_OBJ_FLAG_HIDDEN)) lv_obj_set_style_outline_width(t_orb, size > 125 ? (size - 120) / 3 : 0, 0);
    lv_obj_set_style_outline_color(t_orb, accent, 0);
    lv_obj_set_style_outline_opa(t_orb, LV_OPA_50, 0);
}

static const char *action_label(const char *action)
{
    if (strcmp(action, "approve") == 0) return "Approve";
    if (strcmp(action, "deny") == 0) return "Deny";
    if (strcmp(action, "done") == 0) return "Done";
    if (strcmp(action, "snooze") == 0) return "Later";
    if (strcmp(action, "more") == 0) return "Reply";
    if (strcmp(action, "dismiss") == 0) return "Dismiss";
    return action;
}

static lv_color_t action_color(const char *action)
{
    if (strcmp(action, "approve") == 0) return lv_color_hex(0x2E9E5B);
    if (strcmp(action, "deny") == 0) return lv_color_hex(0xB23A3A);
    if (strcmp(action, "done") == 0 || strcmp(action, "more") == 0) return accent;
    return lv_color_hex(0x33333D);
}

void ui_show_card(const charm_card_t *c, int index, int total)
{
    show_only(card);

    bool approval = strcmp(c->kind, "approval") == 0;
    const char *chip = approval ? "APPROVAL" : strcmp(c->kind, "clarify") == 0 ? "QUESTION"
                                                : strcmp(c->urgency, "now") == 0 ? "NOW"
                                                                                  : "FOR YOU";
    lv_label_set_text(c_chip, chip);
    lv_obj_set_style_text_color(c_chip, approval ? lv_color_hex(0xFFB547) : accent, 0);
    lv_label_set_text(c_title, c->title);
    lv_label_set_text(c_body, c->body);

    int n = c->n_actions;
    for (int i = 0; i < 2; i++) {
        if (i < n) {
            lv_obj_remove_flag(c_btn[i], LV_OBJ_FLAG_HIDDEN);
            lv_label_set_text(c_btn_label[i], action_label(c->actions[i]));
            lv_obj_set_style_bg_color(c_btn[i], action_color(c->actions[i]), 0);
        } else {
            lv_obj_add_flag(c_btn[i], LV_OBJ_FLAG_HIDDEN);
        }
    }
    /* Buttons sit on the bottom arc: side by side, or one centred. */
    if (n == 2) {
        lv_obj_align(c_btn[0], LV_ALIGN_BOTTOM_MID, -72, -82);
        lv_obj_align(c_btn[1], LV_ALIGN_BOTTOM_MID, 72, -82);
    } else {
        lv_obj_align(c_btn[0], LV_ALIGN_BOTTOM_MID, 0, -82);
    }

    char count[32] = "";
    if (total > 1) snprintf(count, sizeof count, "%d of %d", index + 1, total);
    lv_label_set_text(c_count, count);
}

void ui_set_lit(bool lit)
{
    if (lit) lv_obj_add_flag(dim, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_remove_flag(dim, LV_OBJ_FLAG_HIDDEN);
}

void ui_toast(const char *text)
{
    lv_label_set_text(toast, text);
    lv_obj_remove_flag(toast, LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(toast);
    if (toast_timer) {
        lv_timer_reset(toast_timer);
        return;
    }
    toast_timer = lv_timer_create(toast_hide_cb, 2500, NULL);
    lv_timer_set_repeat_count(toast_timer, 1);
}
