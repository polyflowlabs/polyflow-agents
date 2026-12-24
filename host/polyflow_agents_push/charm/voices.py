"""The voices a watch can choose between (docs/charm.md §4.2).

Hermes speaks in one voice per profile, set in its config, and its speech
endpoint takes no voice. So a watch that has chosen one is spoken to by the
local speech service directly: Kokoro, kept loaded behind a small HTTP server
(`POST /speak?voice=<id>`, the text as the body, MP3 back). A watch that has
not chosen, or a host without that service, gets Hermes's voice as before.

A second service may sit beside it: Orpheus, a larger model that sounds more
natural and runs only a little faster than speech. Its sound is not waited
for. `POST /stream?voice=<id>` answers with raw 16-bit sound as it is made,
and the bridge passes that on in short parts (`Voices.stream`).

The watch lists at most eight voices (CHARM_VOICES in its core).
"""

from __future__ import annotations

import asyncio
import json
import logging
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple

from . import store

logger = logging.getLogger(__name__)

DEFAULT_URL = "http://127.0.0.1:8880"
DEFAULT_STREAM_URL = "http://127.0.0.1:8881"

# A streamed voice's id is this and its name on that service.
STREAMED = "orpheus-"
STREAM_RATE = 24000
# The first part is this much sound, so the watch is a little ahead of the
# model from the start. After it, sound is passed on as it arrives, in parts
# no shorter than the second figure.
STREAM_FIRST_SECONDS = 0.45
STREAM_PART_SECONDS = 0.1

# What the watch lists, in this order: the service has some fifty voices, and
# a settings screen on a wrist has room for a few. (id on the service, name.)
CURATED: Tuple[Tuple[str, str], ...] = (
    ("orpheus-leo", "Leo"),
    ("am_michael", "Michael"),
    ("am_fenrir", "Fenrir"),
    ("bm_george", "George"),
    ("bm_fable", "Fable"),
    ("af_heart", "Heart"),
    ("af_bella", "Bella"),
    ("bf_emma", "Emma"),
)

SAMPLE = "Hi. This is how I sound."


def _hang_up(response: Any) -> None:
    """End a streamed answer at once, from any thread. Shutting the socket
    wakes a read that is waiting on it in another thread; a plain close would
    wait for that read instead, and here that would stop the whole bridge."""
    try:
        response.fp.raw._sock.shutdown(socket.SHUT_RDWR)
    except Exception:
        pass
    threading.Thread(target=response.close, daemon=True).start()


class _Stream:
    """One request to the streamed service, which can be given up at any
    moment: before it has answered, mid-answer, or after."""

    def __init__(self, request: urllib.request.Request) -> None:
        self._request = request
        self._response: Any = None
        self._gone = False
        self._lock = threading.Lock()

    def open(self) -> Any:
        response = urllib.request.urlopen(self._request, None, 30.0)

        with self._lock:
            self._response = response
            if self._gone:
                _hang_up(response)

        return response

    def hang_up(self) -> None:
        with self._lock:
            self._gone = True
            if self._response is not None:
                _hang_up(self._response)


class Voices:
    """The speech service, and which voice each device chose."""

    def __init__(self, url: str = DEFAULT_URL, *, stream_url: str = DEFAULT_STREAM_URL, probe_every: float = 60.0) -> None:
        self.url = url.rstrip("/")
        self.stream_url = stream_url.rstrip("/")
        self._probe_every = probe_every
        self._probed_at = 0.0
        self._offered: List[Dict[str, str]] = []

    # ── What is on offer ─────────────────────────────────────────────────

    def _available(self) -> List[str]:
        """What both services have. Either may be missing; both is an error."""
        found: List[str] = []
        errors: List[Exception] = []

        for url, prefix in ((self.url, ""), (self.stream_url, STREAMED)):
            try:
                with urllib.request.urlopen(f"{url}/health", timeout=1.5) as response:
                    found += [prefix + str(v) for v in json.loads(response.read()).get("voices") or []]
            except (OSError, ValueError, urllib.error.URLError) as error:
                errors.append(error)

        if len(errors) == 2:
            raise errors[0]

        return found

    async def offered(self) -> List[Dict[str, str]]:
        """The curated voices the service has. Empty when it is not there."""
        now = time.monotonic()

        if not self._probed_at or now - self._probed_at > self._probe_every:
            self._probed_at = now
            try:
                available = set(await asyncio.to_thread(self._available))
                self._offered = [{"id": vid, "name": name} for vid, name in CURATED if vid in available]
            except (OSError, ValueError, urllib.error.URLError):
                self._offered = []

        return list(self._offered)

    # ── Each device's choice ─────────────────────────────────────────────

    def chosen(self, device_id: str) -> str:
        device = (store.load_config().get("devices") or {}).get(device_id) or {}

        return str(device.get("voice") or "")

    def choose(self, device_id: str, voice: str) -> None:
        """Remember it beside the device's token. "" goes back to Hermes's voice."""
        with store.locked("config"):
            config = store.load_config()
            device = config.setdefault("devices", {}).setdefault(device_id, {})
            if voice:
                device["voice"] = voice
            else:
                device.pop("voice", None)
            store.save_config(config)

    # ── Speech ───────────────────────────────────────────────────────────

    def _speak(self, text: str, voice: str) -> bytes:
        request = urllib.request.Request(
            f"{self.url}/speak?voice={urllib.parse.quote(voice)}", data=text.encode("utf-8"), method="POST"
        )
        with urllib.request.urlopen(request, timeout=max(60.0, len(text) * 0.05)) as response:
            return response.read()

    async def speak(self, text: str, voice: str) -> Optional[Tuple[str, bytes]]:
        audio = await asyncio.to_thread(self._speak, text, voice)

        return ("audio/mpeg", audio) if audio else None

    def streams(self, voice: str) -> bool:
        """Whether this voice's sound comes while it is being made."""
        return voice.startswith(STREAMED)

    async def stream(self, text: str, voice: str) -> AsyncIterator[Tuple[bytes, bool]]:
        """The sound of `text` as (16-bit mono sound at STREAM_RATE, whether
        it is the last), in parts short enough to start playing at once."""
        request = urllib.request.Request(
            f"{self.stream_url}/stream?voice={urllib.parse.quote(voice[len(STREAMED):])}",
            data=text.encode("utf-8"),
            method="POST",
        )
        call = _Stream(request)
        per_second = STREAM_RATE * 2
        want = int(STREAM_FIRST_SECONDS * per_second)
        held = b""
        any_sound = False

        try:
            response = await asyncio.to_thread(call.open)

            while True:
                data = await asyncio.to_thread(response.read1, 16384)
                if not data:
                    break
                held += data
                if len(held) >= want:
                    cut = len(held) & ~1
                    yield held[:cut], False
                    held = held[cut:]
                    want = int(STREAM_PART_SECONDS * per_second)
                    any_sound = True
        finally:
            # However this ends (the speech was cut off mid-word, say), the
            # service must learn that nobody is listening: it speaks for one
            # listener at a time, and an answer left open holds up the next.
            call.hang_up()

        # The end is only known once the model stops, some time after its last
        # word. Nothing is held back to wait for that: what is left goes out,
        # padded to a moment of silence, as the part that says it is the last.
        if held or any_sound:
            yield held[: len(held) & ~1] + bytes(int(0.02 * per_second)), True


class FakeVoices(Voices):
    """For the emulator and the checks: the list, and Hermes's tone for speech."""

    def __init__(self) -> None:
        super().__init__()
        self.spoken: List[Tuple[str, str]] = []

    async def offered(self) -> List[Dict[str, str]]:
        return [{"id": vid, "name": name} for vid, name in CURATED]

    async def speak(self, text: str, voice: str) -> Optional[Tuple[str, bytes]]:
        from .hermes import tone_wav

        self.spoken.append((voice, text))

        return ("audio/wav", tone_wav(0.4))

    async def stream(self, text: str, voice: str) -> AsyncIterator[Tuple[bytes, bool]]:
        from .hermes import tone_wav

        self.spoken.append((voice, text))
        sound = tone_wav(0.3, rate=STREAM_RATE)[44:]

        for index in range(3):
            yield sound, index == 2


def from_config(config: Dict[str, Any]) -> Voices:
    settings = config.get("voices") or {}

    if settings.get("fake") or (config.get("fake_hermes") and "url" not in settings):
        return FakeVoices()

    return Voices(str(settings.get("url") or DEFAULT_URL), stream_url=str(settings.get("stream_url") or DEFAULT_STREAM_URL))
