/* Shared between the state machine (charm_app.c) and the screens (charm_ui.c). */
#ifndef CHARM_INTERNAL_H
#define CHARM_INTERNAL_H

#include <stdbool.h>
#include <stdint.h>

#include "lvgl.h"

#define CHARM_MAX_CARDS 8

typedef struct {
    char id[24];
    char kind[12];    /* proposal | approval | clarify */
    char urgency[8];  /* now | glance | digest */
    char title[72];
    char body[240];
    char actions[2][12];
    int n_actions;
    bool seen_sent;
} charm_card_t;

typedef enum {
    TURN_IDLE = 0,
    TURN_LISTENING = 1,
    TURN_THINKING = 2,
    TURN_SPEAKING = 3,
    TURN_ERROR = 4,
} turn_state_t;

/* Screens (charm_ui.c) */
void ui_init(void);
void ui_set_accent(lv_color_t accent);
void ui_show_face(void);
void ui_update_face(const char *clock, const char *date, const char *status, int queued);
void ui_show_turn(turn_state_t state, const char *heard, const char *status, const char *reply);
void ui_set_level(int percent);
void ui_show_card(const charm_card_t *card, int index, int total);
void ui_set_lit(bool lit);
void ui_toast(const char *text);

/* Callbacks from the screens into the state machine (charm_app.c) */
void app_touch_ptt(bool down);
void app_card_action(int action_index);
void app_dismiss(void);
void app_face_tap(void);

#endif
