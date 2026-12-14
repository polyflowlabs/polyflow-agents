"""The voices a watch can choose between (docs/charm.md §4.2).

Hermes speaks in one voice per profile, set in its config, and its speech
endpoint takes no voice. So a watch that has chosen one is spoken to by the
local speech service directly: Kokoro, kept loaded behind a small HTTP server
(`POST /speak?voice=<id>`, the text as the body, MP3 back). A watch that has
not chosen, or a host without that service, gets Hermes's voice as before.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

from . import store

logger = logging.getLogger(__name__)

DEFAULT_URL = "http://127.0.0.1:8880"

# What the watch lists, in this order: the service has some fifty voices, and
# a settings screen on a wrist has room for a few. (id on the service, name.)
CURATED: Tuple[Tuple[str, str], ...] = (
    ("am_michael", "Michael"),
    ("am_fenrir", "Fenrir"),
    ("am_puck", "Puck"),
    ("bm_george", "George"),
    ("bm_fable", "Fable"),
    ("af_heart", "Heart"),
    ("af_bella", "Bella"),
    ("bf_emma", "Emma"),
)

SAMPLE = "Hi. This is how I sound."


class Voices:
    """The speech service, and which voice each device chose."""

    def __init__(self, url: str = DEFAULT_URL, *, probe_every: float = 60.0) -> None:
        self.url = url.rstrip("/")
        self._probe_every = probe_every
        self._probed_at = 0.0
        self._offered: List[Dict[str, str]] = []

    # ── What is on offer ─────────────────────────────────────────────────

    def _available(self) -> List[str]:
        with urllib.request.urlopen(f"{self.url}/health", timeout=1.5) as response:
            return [str(v) for v in json.loads(response.read()).get("voices") or []]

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


def from_config(config: Dict[str, Any]) -> Voices:
    settings = config.get("voices") or {}

    if settings.get("fake") or (config.get("fake_hermes") and "url" not in settings):
        return FakeVoices()

    return Voices(str(settings.get("url") or DEFAULT_URL))
