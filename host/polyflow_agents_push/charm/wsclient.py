"""A small RFC 6455 WebSocket client on asyncio streams.

The plugin is stdlib-only (see host/pyproject.toml), and the bridge has to dial
Hermes's own `/api/ws` the way the app does. This is the client half of the
protocol and nothing more: text and binary messages, fragmentation, ping/pong
and close. No extensions, no compression.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import ssl
import struct
from typing import Dict, Optional, Tuple
from urllib.parse import urlsplit

_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

OP_CONT, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA

MAX_MESSAGE = 32 * 1024 * 1024


class WebSocketClosed(ConnectionError):
    pass


class WebSocketClient:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self._reader = reader
        self._writer = writer
        self._send_lock = asyncio.Lock()
        self.closed = False

    @classmethod
    async def connect(
        cls, url: str, *, headers: Optional[Dict[str, str]] = None, timeout: float = 15.0
    ) -> "WebSocketClient":
        parts = urlsplit(url)

        if parts.scheme not in ("ws", "wss"):
            raise ValueError(f"not a ws:// or wss:// URL: {url}")

        secure = parts.scheme == "wss"
        host = parts.hostname or "localhost"
        port = parts.port or (443 if secure else 80)
        path = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
        context = ssl.create_default_context() if secure else None

        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(host, port, ssl=context, server_hostname=host if secure else None),
            timeout,
        )

        key = base64.b64encode(os.urandom(16)).decode()
        host_header = host if parts.port is None else f"{host}:{port}"
        lines = [
            f"GET {path} HTTP/1.1",
            f"Host: {host_header}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {key}",
            "Sec-WebSocket-Version: 13",
        ]
        lines += [f"{k}: {v}" for k, v in (headers or {}).items()]
        writer.write(("\r\n".join(lines) + "\r\n\r\n").encode())
        await writer.drain()

        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout)
        status_line, *header_lines = head.decode("latin-1").split("\r\n")

        if " 101 " not in f"{status_line} ":
            writer.close()
            raise ConnectionError(f"WebSocket upgrade refused: {status_line.strip()}")

        received = {}

        for line in header_lines:
            name, _, value = line.partition(":")
            received[name.strip().lower()] = value.strip()

        expected = base64.b64encode(hashlib.sha1((key + _GUID).encode()).digest()).decode()

        if received.get("sec-websocket-accept") != expected:
            writer.close()
            raise ConnectionError("WebSocket upgrade answered with a bad accept key")

        return cls(reader, writer)

    async def _send_frame(self, opcode: int, payload: bytes) -> None:
        if self.closed:
            raise WebSocketClosed("socket is closed")

        header = bytearray([0x80 | opcode])
        length = len(payload)

        if length < 126:
            header.append(0x80 | length)
        elif length < 1 << 16:
            header.append(0x80 | 126)
            header += struct.pack("!H", length)
        else:
            header.append(0x80 | 127)
            header += struct.pack("!Q", length)

        mask = os.urandom(4)
        header += mask
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))

        async with self._send_lock:
            self._writer.write(bytes(header) + masked)
            await self._writer.drain()

    async def send_text(self, text: str) -> None:
        await self._send_frame(OP_TEXT, text.encode("utf-8"))

    async def send_bytes(self, data: bytes) -> None:
        await self._send_frame(OP_BINARY, data)

    async def _read_frame(self) -> Tuple[bool, int, bytes]:
        first, second = await self._reader.readexactly(2)
        fin = bool(first & 0x80)
        opcode = first & 0x0F
        length = second & 0x7F

        if length == 126:
            (length,) = struct.unpack("!H", await self._reader.readexactly(2))
        elif length == 127:
            (length,) = struct.unpack("!Q", await self._reader.readexactly(8))

        if length > MAX_MESSAGE:
            raise WebSocketClosed("frame too large")

        mask = await self._reader.readexactly(4) if second & 0x80 else None
        payload = await self._reader.readexactly(length)

        if mask:
            payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))

        return fin, opcode, payload

    async def recv(self) -> Tuple[int, bytes]:
        """The next whole message as `(opcode, payload)`. Raises when closed."""
        buffer = bytearray()
        message_op: Optional[int] = None

        while True:
            try:
                fin, opcode, payload = await self._read_frame()
            except (asyncio.IncompleteReadError, ConnectionError, OSError) as exc:
                self.closed = True
                raise WebSocketClosed("connection lost") from exc

            if opcode == OP_PING:
                await self._send_frame(OP_PONG, payload)
                continue
            if opcode == OP_PONG:
                continue
            if opcode == OP_CLOSE:
                if not self.closed:
                    try:
                        await self._send_frame(OP_CLOSE, payload[:2])
                    except Exception:
                        pass
                self.closed = True
                raise WebSocketClosed("closed by peer")

            if opcode in (OP_TEXT, OP_BINARY):
                message_op = opcode
                buffer = bytearray(payload)
            elif opcode == OP_CONT and message_op is not None:
                buffer += payload
                if len(buffer) > MAX_MESSAGE:
                    raise WebSocketClosed("message too large")

            if fin and message_op is not None:
                return message_op, bytes(buffer)

    async def close(self) -> None:
        if not self.closed:
            try:
                await self._send_frame(OP_CLOSE, struct.pack("!H", 1000))
            except Exception:
                pass
        self.closed = True
        self._writer.close()
