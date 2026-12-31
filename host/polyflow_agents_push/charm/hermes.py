"""How the bridge talks to Hermes.

`HermesPort` is the seam. Two implementations:

- `HermesClient` dials Hermes the way the app does (`src/backends/hermes/`):
  REST for audio, and the JSON-RPC gateway at `/api/ws` for sessions, turns
  and approvals. Same credential modes (token, password → cookie → ws ticket),
  same RPC names and params. Because it uses only the public API, the bridge
  works whether it runs inside `hermes serve` or beside it.
- `FakeHermes` answers from a script, for the emulator and the checks.

Nothing above this module knows a Hermes RPC name.
"""

from __future__ import annotations

import asyncio
import base64
import io
import itertools
import json
import logging
import math
import struct
import time
import urllib.error
import urllib.parse
import urllib.request
import wave
from http.cookiejar import CookieJar
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple

from .wsclient import OP_TEXT, WebSocketClient, WebSocketClosed

logger = logging.getLogger(__name__)

# Called while a turn runs: ("approval" | "clarify" | "status", payload).
TurnListener = Callable[[str, Dict[str, Any]], Awaitable[None]]

TURN_TIMEOUT_S = 15 * 60
PROMPT_SUBMIT_TIMEOUT_S = 60
LOGIN_REUSE_S = 10 * 60


class HermesError(RuntimeError):
    pass


def pcm_to_wav(pcm: bytes, sample_rate: int = 16000, channels: int = 1) -> bytes:
    out = io.BytesIO()

    with wave.open(out, "wb") as wav:
        wav.setnchannels(channels)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        wav.writeframes(pcm)

    return out.getvalue()


def data_url(mime: str, data: bytes) -> str:
    return f"data:{mime};base64,{base64.b64encode(data).decode()}"


def parse_data_url(url: str) -> Tuple[str, bytes]:
    head, _, body = url.partition(",")
    mime = head[5:].split(";")[0] if head.startswith("data:") else "application/octet-stream"

    return mime or "application/octet-stream", base64.b64decode(body)


class HermesPort:
    """What the bridge needs from an agent host."""

    async def transcribe(self, wav: bytes) -> str:
        raise NotImplementedError

    async def speak(self, text: str) -> Optional[Tuple[str, bytes]]:
        raise NotImplementedError

    async def run_turn(
        self, conversation: str, text: str, images: List[bytes], listener: TurnListener
    ) -> str:
        """Run one turn in the conversation named `conversation`; return the reply."""
        raise NotImplementedError

    async def continue_turn(self, conversation: str, listener: TurnListener) -> str:
        """Wait out a turn already running in `conversation` and return its reply.

        For a turn that halted on a question, was abandoned by whoever was
        waiting on it (the device disconnected), and has just been answered:
        the host carries on, and its reply needs somewhere to go.
        """
        raise NotImplementedError

    async def respond_approval(self, request_id: str, choice: str, session_id: Optional[str] = None) -> bool:
        raise NotImplementedError

    async def respond_clarify(self, request_id: str, answer: str) -> None:
        raise NotImplementedError

    async def open_session(self, conversation: str) -> str:
        """Make sure `conversation` has a session, and return its lasting id."""
        return conversation

    async def start_over(self, conversation: str) -> None:
        """Leave the conversation's session behind: the next turn opens a new one."""
        return None

    # Set by the bridge: the (model, provider) a conversation was moved to, if
    # any. A host that opens a conversation's session afresh puts it back.
    session_model: Optional[Callable[[str], Optional[Tuple[str, str]]]] = None

    async def models(self) -> Tuple[List[Dict[str, str]], Dict[str, str]]:
        """The models a conversation can be moved between, each `{"model",
        "provider"}`, and the one the host uses by itself. Nothing to choose
        between is `([], {})`."""
        return [], {}

    async def set_model(self, conversation: str, model: str, provider: str) -> str:
        """Move `conversation` to a model. Returns "" when done, or a few
        words on why the host would not."""
        raise NotImplementedError

    async def close(self) -> None:
        return None


# ── The real thing ──────────────────────────────────────────────────────────


class HermesClient(HermesPort):
    """A client for `hermes serve`, mirroring the app's `HermesBackend`.

    Config keys (from `charm/config.json` → `hermes`):
      url       http(s)://host:port of hermes serve (default http://127.0.0.1:9119)
      token     bearer token, for a token-mode host
      username / password / provider   for a password-mode host
      profile   the Hermes profile turns run under (the `charm` profile)
    """

    def __init__(
        self,
        config: Dict[str, Any],
        *,
        sessions: Optional[Dict[str, str]] = None,
        remember: Optional[Callable[[str, str], None]] = None,
    ) -> None:
        self.base = str(config.get("url") or "http://127.0.0.1:9119").rstrip("/")
        self.token = str(config.get("token") or "") or None
        self.username = config.get("username")
        self.password = config.get("password")
        self.provider = config.get("provider") or "basic"
        self.profile = config.get("profile") or None

        self._cookies = CookieJar()
        self._opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self._cookies))
        self._last_login = 0.0

        self._ws: Optional[WebSocketClient] = None
        self._reader: Optional[asyncio.Task] = None
        self._connect_lock = asyncio.Lock()
        self._ids = itertools.count(1)
        self._pending: Dict[int, asyncio.Future] = {}
        # Runtime session id → queue of events for the turn running in it.
        self._listeners: Dict[str, asyncio.Queue] = {}
        # Conversation name → stored session id, and stored → runtime. The
        # first survives restarts (`remember`); runtime ids never do.
        self._stored: Dict[str, str] = dict(sessions or {})
        self._remember = remember
        self._runtime: Dict[str, str] = {}

    # ── REST ────────────────────────────────────────────────────────────

    def _with_profile(self, path: str) -> str:
        if not self.profile:
            return path

        sep = "&" if "?" in path else "?"

        return f"{path}{sep}profile={urllib.parse.quote(self.profile)}"

    def _request_sync(self, method: str, path: str, body: Any = None, timeout: float = 30.0) -> Any:
        headers = {"Accept": "application/json"}

        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"

        data = None

        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"

        request = urllib.request.Request(f"{self.base}{self._with_profile(path)}", data=data, method=method, headers=headers)

        try:
            with self._opener.open(request, timeout=timeout) as response:
                text = response.read().decode("utf-8")
        except urllib.error.HTTPError as exc:
            raise HermesError(f"{method} {path} → {exc.code}: {exc.read()[:200]!r}") from exc

        return json.loads(text) if text else None

    async def _request(self, method: str, path: str, body: Any = None, timeout: float = 30.0) -> Any:
        return await asyncio.to_thread(self._request_sync, method, path, body, timeout)

    async def _login_if_needed(self) -> None:
        if self.token or not (self.username and self.password):
            return

        if time.time() - self._last_login < LOGIN_REUSE_S:
            return

        await self._request(
            "POST",
            "/auth/password-login",
            {"provider": self.provider, "username": self.username, "password": self.password},
            timeout=20,
        )
        self._last_login = time.time()

    async def transcribe(self, wav: bytes) -> str:
        await self._login_if_needed()
        result = await self._request(
            "POST",
            "/api/audio/transcribe",
            {"data_url": data_url("audio/wav", wav), "mime_type": "audio/wav"},
            timeout=max(60, len(wav) / 16000),
        )

        return str((result or {}).get("transcript") or "").strip()

    async def speak(self, text: str) -> Optional[Tuple[str, bytes]]:
        if not text.strip():
            return None

        await self._login_if_needed()
        result = await self._request("POST", "/api/audio/speak", {"text": text}, timeout=max(60, len(text) * 0.05))

        if not result or not result.get("data_url"):
            return None

        mime, data = parse_data_url(str(result["data_url"]))

        return str(result.get("mime_type") or mime), data

    # ── Gateway ─────────────────────────────────────────────────────────

    async def _ws_url(self) -> str:
        scheme = "wss" if self.base.startswith("https") else "ws"
        params: Dict[str, str] = {}

        if self.profile:
            params["profile"] = self.profile

        if self.token:
            params["token"] = self.token
        elif self.username and self.password:
            # A session-authenticated host cannot take a credential on the
            # upgrade, so it is a single-use ticket, minted right before dialling.
            ticket = await self._request("POST", "/api/auth/ws-ticket", timeout=10)
            params["ticket"] = str(ticket["ticket"])

        host = self.base.split("://", 1)[1]
        query = urllib.parse.urlencode(params)

        return f"{scheme}://{host}/api/ws" + (f"?{query}" if query else "")

    async def _ensure_ws(self) -> None:
        async with self._connect_lock:
            if self._ws is not None and not self._ws.closed:
                return

            await self._login_if_needed()
            self._ws = await WebSocketClient.connect(await self._ws_url())
            # Runtime ids do not survive a reconnect; stored ids do.
            self._runtime.clear()
            self._reader = asyncio.create_task(self._read_loop(self._ws))

    async def _read_loop(self, ws: WebSocketClient) -> None:
        try:
            while True:
                opcode, payload = await ws.recv()

                if opcode != OP_TEXT:
                    continue

                try:
                    frame = json.loads(payload)
                except ValueError:
                    continue

                if frame.get("method") == "event":
                    params = frame.get("params") or {}
                    queue = self._listeners.get(str(params.get("session_id") or ""))

                    if queue is not None:
                        queue.put_nowait(params)
                    continue

                future = self._pending.pop(frame.get("id"), None)

                if future is not None and not future.done():
                    if frame.get("error"):
                        future.set_exception(HermesError(str(frame["error"].get("message") or frame["error"])))
                    else:
                        future.set_result(frame.get("result"))
        except WebSocketClosed:
            pass
        finally:
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(HermesError("gateway connection lost"))
            self._pending.clear()

            for queue in self._listeners.values():
                queue.put_nowait({"type": "error", "payload": {"message": "gateway connection lost"}})

    async def _rpc(self, method: str, params: Dict[str, Any], timeout: float = 30.0) -> Any:
        await self._ensure_ws()
        assert self._ws is not None
        request_id = next(self._ids)
        future: asyncio.Future = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        await self._ws.send_text(json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}))

        return await asyncio.wait_for(future, timeout)

    async def _runtime_for(self, conversation: str) -> str:
        stored = self._stored.get(conversation)

        if stored and stored in self._runtime:
            return self._runtime[stored]

        profile = {"profile": self.profile} if self.profile else {}

        runtime = ""

        if stored:
            try:
                result = await self._rpc("session.resume", {"session_id": stored, **profile})
                runtime = str((result or {}).get("session_id") or stored)
            except HermesError as exc:
                # Deleted on the host, or from another profile: start afresh
                # rather than failing every turn on a session that is gone.
                logger.warning("[charm] could not resume %s (%s); starting a new session", stored, exc)
                stored = None

        if not stored:
            result = await self._rpc("session.create", dict(profile))
            runtime = str(result["session_id"])
            stored = str(result.get("stored_session_id") or runtime)
            self._stored[conversation] = stored

            if self._remember is not None:
                try:
                    self._remember(conversation, stored)
                except OSError:
                    logger.warning("[charm] could not save the session for %s", conversation, exc_info=True)

        self._runtime[stored] = runtime

        # Opened afresh, it is on the profile's model again: put back the one
        # this conversation was moved to.
        wanted = self.session_model(conversation) if self.session_model else None

        if wanted:
            try:
                await self._set_model(runtime, *wanted)
            except Exception:
                logger.warning("[charm] could not put %s back on %s", conversation, wanted[0], exc_info=True)

        return runtime

    async def models(self) -> Tuple[List[Dict[str, str]], Dict[str, str]]:
        await self._login_if_needed()
        options = await self._request("GET", "/api/model/options", timeout=10) or {}
        current = next((p for p in options.get("providers") or [] if p.get("is_current")), None)

        if not current:
            return [], {}

        slug = str(current.get("slug") or "")
        own = {"model": str(options.get("model") or ""), "provider": slug}

        return [{"model": str(m), "provider": slug} for m in current.get("models") or []], own

    async def _set_model(self, runtime: str, model: str, provider: str) -> str:
        # The same call the app makes for a chat (its `setSessionModel`): the
        # value is the argument `/model` takes, and the session id keeps it
        # from rewriting the profile's default.
        value = f"{model} --provider {provider}" if provider else model
        result = await self._rpc("config.set", {"key": "model", "value": value, "session_id": runtime}) or {}

        if result.get("confirm_required"):
            return str(result.get("confirm_message") or "That model needs confirming first")

        return ""

    async def set_model(self, conversation: str, model: str, provider: str) -> str:
        return await self._set_model(await self._runtime_for(conversation), model, provider)

    def stored_session(self, conversation: str) -> Optional[str]:
        return self._stored.get(conversation)

    async def open_session(self, conversation: str) -> str:
        runtime = await self._runtime_for(conversation)

        return self._stored.get(conversation) or runtime

    async def start_over(self, conversation: str) -> None:
        stored = self._stored.pop(conversation, None)
        runtime = self._runtime.pop(stored, None) if stored else None

        if stored:
            logger.info("[charm] %s leaves session %s behind", conversation, stored)

        if runtime:
            # Only lets the host free it; the session stays in its history.
            try:
                await self._rpc("session.close", {"session_id": runtime}, timeout=10)
            except (HermesError, asyncio.TimeoutError, ConnectionError):
                logger.info("[charm] could not close session %s", stored, exc_info=True)

    async def run_turn(self, conversation: str, text: str, images: List[bytes], listener: TurnListener) -> str:
        runtime = await self._runtime_for(conversation)
        queue: asyncio.Queue = asyncio.Queue()
        self._listeners[runtime] = queue

        try:
            # Attach, then submit, awaited in order: an attach queues the file
            # on the session and the next submit consumes it (see index.ts).
            for index, jpeg in enumerate(images):
                await self._rpc(
                    "image.attach_bytes",
                    {"session_id": runtime, "content_base64": base64.b64encode(jpeg).decode(), "filename": f"charm-{int(time.time())}-{index}.jpg"},
                    timeout=120,
                )

            await self._rpc(
                "prompt.submit",
                {"session_id": runtime, "text": text or "What is this?"},
                timeout=PROMPT_SUBMIT_TIMEOUT_S,
            )

            return await self._collect(conversation, runtime, queue, listener)
        finally:
            self._listeners.pop(runtime, None)

    async def continue_turn(self, conversation: str, listener: TurnListener) -> str:
        runtime = await self._runtime_for(conversation)
        queue: asyncio.Queue = asyncio.Queue()
        self._listeners[runtime] = queue

        try:
            return await self._collect(conversation, runtime, queue, listener)
        finally:
            self._listeners.pop(runtime, None)

    async def _collect(self, conversation: str, runtime: str, queue: asyncio.Queue, listener: TurnListener) -> str:
        """Read a turn's events until its final message."""
        reply = ""
        deadline = time.monotonic() + TURN_TIMEOUT_S

        while True:
            remaining = deadline - time.monotonic()

            if remaining <= 0:
                raise HermesError("turn timed out")

            event = await asyncio.wait_for(queue.get(), remaining)
            kind = str(event.get("type") or "")
            payload = event.get("payload") or {}

            if kind == "message.delta":
                reply += str(payload.get("text") or "")
            elif kind == "message.interim":
                reply = str(payload.get("text") or reply)
            elif kind == "message.complete":
                final = payload.get("text") if isinstance(payload, dict) else None
                return str(final or reply).strip()
            elif kind in ("approval.request", "clarify.request"):
                await listener(kind.split(".")[0], {**payload, "session_id": self._stored.get(conversation) or runtime})
            elif kind == "status.update":
                await listener("status", payload)
            elif kind == "error":
                raise HermesError(str(payload.get("message") or "the host reported an error"))

    async def respond_approval(self, request_id: str, choice: str, session_id: Optional[str] = None) -> bool:
        params: Dict[str, Any] = {"choice": choice, "request_id": request_id}

        if session_id:
            runtime = self._runtime.get(session_id)
            if runtime:
                params["session_id"] = runtime

        result = await self._rpc("approval.respond", params)

        # Zero resolved means it was answered elsewhere or expired.
        return not (isinstance(result, dict) and result.get("resolved") == 0)

    async def respond_clarify(self, request_id: str, answer: str) -> None:
        await self._rpc("clarify.respond", {"request_id": request_id, "answer": answer})

    async def close(self) -> None:
        if self._ws is not None:
            await self._ws.close()
        if self._reader is not None:
            self._reader.cancel()


# ── The emulator's Hermes ───────────────────────────────────────────────────


def tone_wav(seconds: float = 0.6, freq: float = 660.0, rate: int = 16000) -> bytes:
    """A short soft tone, so the emulator has something to play back."""
    frames = int(seconds * rate)
    samples = bytearray()

    for n in range(frames):
        envelope = min(1.0, n / 400, (frames - n) / 400)
        samples += struct.pack("<h", int(6000 * envelope * math.sin(2 * math.pi * freq * n / rate)))

    return pcm_to_wav(bytes(samples), rate)


class FakeHermes(HermesPort):
    """A scripted host. Say (or type, via `transcript`) a phrase:

    - containing "delete" or "approve" → the turn halts on an approval card
    - containing "remind" → the turn halts on a question (clarify)
    - containing "photo" or a snap attached → it describes "the picture"
    - anything else → an echo, with a short tone as its speech
    """

    def __init__(self, transcript: str = "What's on my calendar today?", *, delay: float = 0.4) -> None:
        self.transcript = transcript
        self.delay = delay
        self.model_sets: List[Tuple[str, str, str]] = []
        self.approvals: Dict[str, asyncio.Future] = {}
        self.clarifies: Dict[str, asyncio.Future] = {}
        self.turns: List[Dict[str, Any]] = []
        self._seq = itertools.count(1)
        # A turn runs on the "host" whether or not anyone is waiting on it,
        # like a real one: the caller's wait is shielded from the work.
        self._work: Dict[str, asyncio.Task] = {}

    async def transcribe(self, wav: bytes) -> str:
        await asyncio.sleep(self.delay)

        return self.transcript

    async def speak(self, text: str) -> Optional[Tuple[str, bytes]]:
        return ("audio/wav", tone_wav(min(1.5, 0.2 + len(text) / 200)))

    async def run_turn(self, conversation: str, text: str, images: List[bytes], listener: TurnListener) -> str:
        self.turns.append({"conversation": conversation, "text": text, "images": len(images)})
        work = asyncio.ensure_future(self._agent(conversation, text, images, listener))
        self._work[conversation] = work

        return await asyncio.shield(work)

    async def continue_turn(self, conversation: str, listener: TurnListener) -> str:
        work = self._work.get(conversation)

        if work is None:
            raise HermesError("no turn is running in that conversation")

        return await asyncio.shield(work)

    async def _agent(self, conversation: str, text: str, images: List[bytes], listener: TurnListener) -> str:
        asked = text.split("\n\nUser request:\n", 1)[-1].lower()

        # "What is this?" with nothing to look at: ask for a photo, as a model
        # told of the watch's camera would (bridge.py, LOOK_FORMAT).
        if "what is this" in asked and not images:
            await asyncio.sleep(self.delay)

            return json.dumps({"short": "Show me.", "full": "I need to see it. Point the camera at it.", "look": True})

        answer = await self._answer(conversation, text, images, listener)
        first, separator, _ = answer.partition(". ")
        short = first + "." if separator else answer
        return json.dumps({"short": short, "full": answer})

    async def _answer(self, conversation: str, text: str, images: List[bytes], listener: TurnListener) -> str:
        await asyncio.sleep(self.delay)
        text = text.split("\n\nUser request:\n", 1)[-1]
        lowered = text.lower()

        if "delete" in lowered or "approve" in lowered:
            request_id = f"req-{next(self._seq)}"
            future: asyncio.Future = asyncio.get_running_loop().create_future()
            self.approvals[request_id] = future
            await listener(
                "approval",
                {"request_id": request_id, "command": "rm -rf ~/Downloads/old-builds", "description": "delete files", "session_id": conversation},
            )
            choice = await asyncio.wait_for(future, 300)

            return "Done — I removed the old builds." if choice != "deny" else "Okay, I left them alone."

        if "remind" in lowered:
            request_id = f"clr-{next(self._seq)}"
            future = asyncio.get_running_loop().create_future()
            self.clarifies[request_id] = future
            await listener("clarify", {"request_id": request_id, "question": "Remind you about what, and when?"})
            answer = await asyncio.wait_for(future, 900)

            if answer.startswith("(No answer"):
                return "No answer, so I didn't set a reminder."

            return f"Okay, I'll remind you: {answer.rstrip('.')}."

        if images or "photo" in lowered:
            return f"That looks like a picture ({len(images)} attached). In the real stack the model would describe it."

        await listener("status", {"kind": "thinking", "text": "Checking your calendar"})

        return f"You said: {text.rstrip('.?!')}. You have two meetings today; the first is at 10:30."

    async def models(self) -> Tuple[List[Dict[str, str]], Dict[str, str]]:
        listed = [{"model": "vendor/small-1", "provider": "fake"}, {"model": "vendor/large-1", "provider": "fake"}, {"model": "pricey-1", "provider": "fake"}]

        return listed, listed[0]

    async def set_model(self, conversation: str, model: str, provider: str) -> str:
        if model.startswith("pricey"):
            return "That model needs confirming first"

        self.model_sets.append((conversation, model, provider))

        return ""

    async def respond_approval(self, request_id: str, choice: str, session_id: Optional[str] = None) -> bool:
        future = self.approvals.pop(request_id, None)

        if future is None or future.done():
            return False

        future.set_result(choice)

        return True

    async def respond_clarify(self, request_id: str, answer: str) -> None:
        future = self.clarifies.pop(request_id, None)

        if future is None or future.done():
            raise HermesError("no question with that id is waiting")

        future.set_result(answer)


def from_config(config: Dict[str, Any]) -> HermesPort:
    hermes = config.get("hermes") or {}

    if config.get("fake_hermes") or hermes.get("fake"):
        return FakeHermes(str(hermes.get("transcript") or "What's on my calendar today?"))

    from . import store

    return HermesClient(hermes, sessions=store.load_sessions(), remember=store.save_session)
