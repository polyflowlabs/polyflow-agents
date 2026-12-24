#!/opt/hermes/.venv/bin/python
"""The side door: the watch's way in, and where a phone trades its pairing code.

Hermes opens a plugin's socket only to someone signed in to Hermes. A watch is
not: it holds the token it was paired with and nothing else, and the bridge
checks that token in the watch's first message. So this listens on a port of
its own, takes one kind of request (the upgrade to the watch bridge's socket),
and passes it to Hermes with the bridge's own sign-in added. The watch never
holds that sign-in, and nothing else in Hermes can be reached through here:
the request sent on is written here, not copied from the caller.

A phone that has scanned a pairing code is not signed in either, so it trades
the code here (`POST /pair`) for a token of its own. A code works once, for ten
minutes; see the plugin's pairing.py.
"""
from __future__ import annotations

import asyncio
import json
import re
import sys
from pathlib import Path

PORT = 9121
HERMES = ("127.0.0.1", 9119)
ROUTE = "/api/plugins/polyflow_agents_push/charm/ws"
SETTINGS = Path("/opt/data/polyflow_agents_push/charm/config.json")
PLUGINS = "/opt/data/plugins"
LIMIT = 8192  # of a request's or an answer's headers
WAIT = 10  # seconds for those headers to arrive
OPEN = 32  # connections at once
KEY = re.compile(r"[A-Za-z0-9+/]{22}==")

REFUSED = b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
PAIR = "/pair"
BODY = 2048  # of a pairing request


def answer(status: str, body: dict) -> bytes:
    text = json.dumps(body).encode()
    head = f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {len(text)}\r\nConnection: close\r\n\r\n"
    return head.encode() + text


def pairing_length(head: bytes) -> int | None:
    """The body length of a request to trade a pairing code; None for any other request."""
    try:
        lines = head.decode("latin-1").split("\r\n")
        method, target, version = lines[0].split(" ")
    except ValueError:
        return None
    if method != "POST" or version != "HTTP/1.1" or target != PAIR:
        return None
    for line in lines[1:]:
        name, colon, value = line.partition(":")
        if colon and name.strip().lower() == "content-length" and value.strip().isdigit():
            length = int(value.strip())
            return length if 0 < length <= BODY else None

    return None


def pair(body: bytes) -> bytes:
    """Trade a code for a token. The plugin holds the rules; this only carries the answer."""
    try:
        asked = json.loads(body)
        code, name = asked["code"], asked.get("name", "")
    except (ValueError, KeyError, TypeError, AttributeError):
        return answer("400 Bad Request", {"error": "bad_request"})
    if PLUGINS not in sys.path:
        sys.path.insert(0, PLUGINS)
    from polyflow_agents_push import pairing

    phone = pairing.redeem(code, name if isinstance(name, str) else "")
    if phone is None:
        return answer("403 Forbidden", {"error": "code_not_valid"})

    return answer("200 OK", {"token": phone["token"], "id": phone["id"]})

open_now = 0


def upgrade(head: bytes) -> str | None:
    """The socket key of a request to open the watch's socket; None for any other request."""
    try:
        lines = head.decode("latin-1").split("\r\n")
        method, target, version = lines[0].split(" ")
    except ValueError:
        return None
    if method != "GET" or version != "HTTP/1.1" or target.split("?", 1)[0] != ROUTE:
        return None
    headers = {}
    for line in lines[1:]:
        name, colon, value = line.partition(":")
        if colon:
            headers[name.strip().lower()] = value.strip()
    key = headers.get("sec-websocket-key", "")
    if headers.get("upgrade", "").lower() != "websocket" or not KEY.fullmatch(key):
        return None
    if headers.get("sec-websocket-version") != "13":
        return None

    return key


def request(key: str, token: str) -> bytes:
    return (
        f"GET {ROUTE}?token={token} HTTP/1.1\r\n"
        f"Host: {HERMES[0]}:{HERMES[1]}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    ).encode()


async def headers(reader: asyncio.StreamReader) -> bytes | None:
    try:
        return await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), WAIT)
    except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, OSError):
        return None


async def pump(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except OSError:
        pass
    finally:
        writer.close()


async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    global open_now
    inner = None
    open_now += 1
    try:
        head = await headers(reader) if open_now <= OPEN else None
        length = pairing_length(head[:-4]) if head else None
        if length is not None:
            body = await asyncio.wait_for(reader.readexactly(length), WAIT)
            writer.write(await asyncio.to_thread(pair, body))
            return
        key = upgrade(head[:-4]) if head else None
        if key is None:
            writer.write(REFUSED)
            return
        token = json.loads(SETTINGS.read_text())["hermes"]["token"]
        inner_reader, inner = await asyncio.open_connection(*HERMES, limit=LIMIT)
        inner.write(request(key, token))
        answer = await headers(inner_reader)
        if not answer or not answer.startswith(b"HTTP/1.1 101 "):
            writer.write(REFUSED)
            return
        writer.write(answer)
        await asyncio.gather(pump(reader, inner), pump(inner_reader, writer))
    except (OSError, ValueError, KeyError, asyncio.TimeoutError, asyncio.IncompleteReadError) as problem:
        print(f"watch door: {type(problem).__name__}", file=sys.stderr, flush=True)
    finally:
        open_now -= 1
        for end in (writer, inner):
            if end is not None:
                end.close()


async def main() -> None:
    server = await asyncio.start_server(serve, "0.0.0.0", PORT, limit=LIMIT)
    print(f"watch door: listening on {PORT}", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
