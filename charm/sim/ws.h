/* A minimal WebSocket client for the simulator: ws:// only, non-blocking polls
 * on the UI thread. The device uses esp_websocket_client (with TLS) instead. */
#ifndef CHARM_SIM_WS_H
#define CHARM_SIM_WS_H

#include <stddef.h>
#include <stdint.h>

typedef struct ws ws_t;

/* 0x1 text, 0x2 binary. `data` is valid only during the call. */
typedef void (*ws_message_cb)(int opcode, const uint8_t *data, size_t len, void *ctx);

ws_t *ws_connect(const char *url, char *err, size_t errlen);
int ws_send(ws_t *ws, int opcode, const uint8_t *data, size_t len);
/* Read whatever has arrived and dispatch whole messages. -1 once closed. */
int ws_poll(ws_t *ws, ws_message_cb cb, void *ctx);
void ws_close(ws_t *ws);

#endif
