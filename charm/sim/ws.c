#define _POSIX_C_SOURCE 200809L
#include "ws.h"

#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#define MAX_MESSAGE (8 * 1024 * 1024)

struct ws {
    int fd;
    uint8_t *in;
    size_t in_len, in_cap;
    uint8_t *msg; /* fragmented message being assembled */
    size_t msg_len, msg_cap;
    int msg_op;
};

static int send_all(int fd, const uint8_t *data, size_t len)
{
    while (len > 0) {
        ssize_t n = send(fd, data, len, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                struct timespec ts = {0, 1000000};
                nanosleep(&ts, NULL);
                continue;
            }
            return -1;
        }
        data += n;
        len -= (size_t)n;
    }
    return 0;
}

static void b64(const uint8_t *in, size_t len, char *out)
{
    static const char t[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t o = 0;
    for (size_t i = 0; i < len; i += 3) {
        uint32_t v = (uint32_t)in[i] << 16 | (i + 1 < len ? (uint32_t)in[i + 1] << 8 : 0) | (i + 2 < len ? in[i + 2] : 0);
        out[o++] = t[(v >> 18) & 63];
        out[o++] = t[(v >> 12) & 63];
        out[o++] = i + 1 < len ? t[(v >> 6) & 63] : '=';
        out[o++] = i + 2 < len ? t[v & 63] : '=';
    }
    out[o] = '\0';
}

ws_t *ws_connect(const char *url, char *err, size_t errlen)
{
    if (strncmp(url, "ws://", 5) != 0) {
        snprintf(err, errlen, "only ws:// URLs in the simulator");
        return NULL;
    }
    char host[256], port[8] = "80", path[512] = "/";
    const char *p = url + 5;
    const char *slash = strchr(p, '/');
    size_t hostlen = slash ? (size_t)(slash - p) : strlen(p);
    if (hostlen >= sizeof host) hostlen = sizeof host - 1;
    memcpy(host, p, hostlen);
    host[hostlen] = '\0';
    if (slash) snprintf(path, sizeof path, "%s", slash);
    char *colon = strrchr(host, ':');
    if (colon) {
        snprintf(port, sizeof port, "%s", colon + 1);
        *colon = '\0';
    }

    struct addrinfo hints = {0}, *res = NULL;
    hints.ai_socktype = SOCK_STREAM;
    int rc = getaddrinfo(host, port, &hints, &res);
    if (rc != 0) {
        snprintf(err, errlen, "resolve %s: %s", host, gai_strerror(rc));
        return NULL;
    }
    int fd = -1;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd < 0) continue;
        if (connect(fd, ai->ai_addr, ai->ai_addrlen) == 0) break;
        close(fd);
        fd = -1;
    }
    freeaddrinfo(res);
    if (fd < 0) {
        snprintf(err, errlen, "connect %s:%s: %s", host, port, strerror(errno));
        return NULL;
    }

    uint8_t nonce[16];
    for (int i = 0; i < 16; i++) nonce[i] = (uint8_t)rand();
    char key[32];
    b64(nonce, sizeof nonce, key);

    char req[1024];
    int n = snprintf(req, sizeof req,
                     "GET %s HTTP/1.1\r\nHost: %s:%s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                     "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
                     path, host, port, key);
    if (send_all(fd, (const uint8_t *)req, (size_t)n) < 0) {
        snprintf(err, errlen, "send handshake: %s", strerror(errno));
        close(fd);
        return NULL;
    }

    struct timeval tv = {5, 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    char resp[2048];
    size_t got = 0;
    while (got < sizeof resp - 1) {
        ssize_t r = recv(fd, resp + got, 1, 0); /* byte-wise: never read past the headers */
        if (r <= 0) {
            snprintf(err, errlen, "handshake: no response");
            close(fd);
            return NULL;
        }
        got += (size_t)r;
        resp[got] = '\0';
        if (got >= 4 && memcmp(resp + got - 4, "\r\n\r\n", 4) == 0) break;
    }
    if (strncmp(resp, "HTTP/1.1 101", 12) != 0) {
        char *eol = strstr(resp, "\r\n");
        if (eol) *eol = '\0';
        snprintf(err, errlen, "upgrade refused: %s", resp);
        close(fd);
        return NULL;
    }

    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
    ws_t *ws = calloc(1, sizeof *ws);
    ws->fd = fd;
    return ws;
}

int ws_send(ws_t *ws, int opcode, const uint8_t *data, size_t len)
{
    if (!ws) return -1;
    uint8_t head[14];
    size_t h = 0;
    head[h++] = (uint8_t)(0x80 | opcode);
    if (len < 126) {
        head[h++] = (uint8_t)(0x80 | len);
    } else if (len < 65536) {
        head[h++] = 0x80 | 126;
        head[h++] = (uint8_t)(len >> 8);
        head[h++] = (uint8_t)len;
    } else {
        head[h++] = 0x80 | 127;
        for (int i = 7; i >= 0; i--) head[h++] = (uint8_t)((uint64_t)len >> (8 * i));
    }
    uint8_t mask[4];
    for (int i = 0; i < 4; i++) mask[i] = (uint8_t)rand();
    memcpy(head + h, mask, 4);
    h += 4;

    uint8_t *frame = malloc(h + len);
    if (!frame) return -1;
    memcpy(frame, head, h);
    for (size_t i = 0; i < len; i++) frame[h + i] = data[i] ^ mask[i & 3];
    int rc = send_all(ws->fd, frame, h + len);
    free(frame);
    return rc;
}

static int append(uint8_t **buf, size_t *len, size_t *cap, const uint8_t *data, size_t n)
{
    if (*len + n > MAX_MESSAGE) return -1;
    if (*len + n > *cap) {
        size_t next = *cap ? *cap : 4096;
        while (next < *len + n) next *= 2;
        uint8_t *grown = realloc(*buf, next);
        if (!grown) return -1;
        *buf = grown;
        *cap = next;
    }
    memcpy(*buf + *len, data, n);
    *len += n;
    return 0;
}

int ws_poll(ws_t *ws, ws_message_cb cb, void *ctx)
{
    if (!ws) return -1;
    uint8_t chunk[16384];
    for (;;) {
        ssize_t r = recv(ws->fd, chunk, sizeof chunk, 0);
        if (r > 0) {
            if (append(&ws->in, &ws->in_len, &ws->in_cap, chunk, (size_t)r) < 0) return -1;
            continue;
        }
        if (r == 0) return -1;
        if (errno == EAGAIN || errno == EWOULDBLOCK) break;
        if (errno == EINTR) continue;
        return -1;
    }

    size_t off = 0;
    while (ws->in_len - off >= 2) {
        const uint8_t *p = ws->in + off;
        int fin = p[0] & 0x80, op = p[0] & 0x0F;
        uint64_t len = p[1] & 0x7F;
        size_t h = 2;
        if (len == 126) {
            if (ws->in_len - off < 4) break;
            len = (uint64_t)p[2] << 8 | p[3];
            h = 4;
        } else if (len == 127) {
            if (ws->in_len - off < 10) break;
            len = 0;
            for (int i = 0; i < 8; i++) len = len << 8 | p[2 + i];
            h = 10;
        }
        if (p[1] & 0x80) h += 4; /* servers do not mask, but tolerate it */
        if (ws->in_len - off < h + len) break;
        const uint8_t *payload = p + h;

        if (op == 0x9) {
            ws_send(ws, 0xA, payload, (size_t)len);
        } else if (op == 0x8) {
            return -1;
        } else if (op == 0x1 || op == 0x2 || op == 0x0) {
            if (op != 0x0) {
                ws->msg_len = 0;
                ws->msg_op = op;
            }
            if (append(&ws->msg, &ws->msg_len, &ws->msg_cap, payload, (size_t)len) < 0) return -1;
            if (fin) {
                /* NUL-terminate text so the receiver can treat it as a string. */
                uint8_t zero = 0;
                append(&ws->msg, &ws->msg_len, &ws->msg_cap, &zero, 1);
                cb(ws->msg_op, ws->msg, ws->msg_len - 1, ctx);
                ws->msg_len = 0;
            }
        }
        off += h + (size_t)len;
    }
    if (off) {
        memmove(ws->in, ws->in + off, ws->in_len - off);
        ws->in_len -= off;
    }
    return 0;
}

void ws_close(ws_t *ws)
{
    if (!ws) return;
    uint8_t code[2] = {0x03, 0xE8};
    ws_send(ws, 0x8, code, 2);
    close(ws->fd);
    free(ws->in);
    free(ws->msg);
    free(ws);
}
