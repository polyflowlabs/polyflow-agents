"""The bridge: one connection per device, translating the small device protocol
(`protocol.py`) into Hermes turns and gate decisions (docs/charm.md §3–§5).

Transport-agnostic: `serve()` takes anything with `recv/send_text/send_bytes`,
so the same code runs behind FastAPI in `hermes serve`, behind the emulator's
dev server, and in the checks.
"""

from __future__ import annotations

import asyncio
import contextlib
import datetime
import hashlib
import hmac
import json
import logging
import time
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable, Dict, List, Optional, Protocol, Tuple

from . import protocol, store, triage
from .gate import REMINDER_SOURCE, Gate, Proposal
from .hermes import HermesError, HermesPort, TurnListener, pcm_to_wav
from .context import Context
from .models import Models, split_id
from .voices import SAMPLE, STREAM_RATE, Voices

logger = logging.getLogger(__name__)

HELLO_TIMEOUT_S = 10.0
INBOX_POLL_S = 1.0
HOUSEKEEPING_S = 30.0
# A question nobody answers stops blocking the conversation after this long.
QUESTION_TIMEOUT_S = 5 * 60.0
# What the agent is told when a question goes unanswered (timeout, dismissed).
NO_ANSWER = "(No answer from the user. Continue without it, using your best judgement, or stop if you can't.)"
RESPONSE_FORMAT = (
    "For this watch, reply with a single JSON object and nothing else: no text before or "
    'after it, and no Markdown around it. It has two string fields, "short" and "full". '
    '"short" must be a conversational, self-contained spoken answer of about 15 words or '
    'fewer. "full" must contain the complete answer with any useful details.\n'
    "For anything that changes (weather, news, scores, prices), look it up with a tool every time "
    'before answering. If you can\'t, say so in "short"; never guess a figure.\n'
    'Add a third field, "widget", only in two cases. When the answer is the weather now: '
    # No real figures here: small models gave the example's back as the weather.
    '{"kind": "weather", "temp": "<degrees now>°", "condition": "<condition>", '
    '"high": "<today\'s high>°", "low": "<today\'s low>°", "place": "<city>"}, filled in from what '
    'the tool returned, where "condition" is one of clear, cloudy, rain, snow, storm or fog. '
    'When the answer is one number or short figure: {"kind": "stat", "value": "3h 12m", '
    '"label": "until your flight"}, with "value" at most 8 characters. For any other answer, '
    'leave "widget" out.\n'
    "When the user asks you to watch for something, or to tell them when something happens, "
    'do not promise to remember: add "watch": {"what": "what to check and what counts as it '
    'having happened, complete enough to act on without this conversation", "days": 7}, and say '
    'in "short" that you will let them know. When they ask you to stop watching something, '
    'add "unwatch" with a few words naming it.\n'
    "You keep the user's reminders, lists and notes by adding fields to the reply; nothing else "
    "keeps them, so never say you have without the field. "
    'A reminder: "remind": {"what": "call the dentist", "at": "2026-03-14T09:00"}, the time in the '
    'user\'s own time as told to you with each message, or "in_minutes": 20 in place of "at". '
    'To cancel one: "unremind" with a few words naming it. '
    'A list: "list": {"name": "shopping", "add": ["milk", "eggs"], "remove": ["bread"]}; '
    '"clear": true empties it. A new name starts a new list. '
    'A note: "note": "the spare key is with Sam"; to drop one, "unnote" with a few words naming it. '
    "What is kept is told to you with each message: answer questions about it from that."
)
# What every later turn in a session carries instead (context.py).
RESPONSE_REMINDER = (
    '(Reply in the same form as before: one JSON object with "short" and "full", and "widget", '
    '"watch", "unwatch", "remind", "unremind", "list", "note" or "unnote" only where they apply. '
    "Look up anything that changes; never guess it.)"
)
# Added to either, for a watch with a camera.
LOOK_FORMAT = (
    "This watch has a camera. When you need to see something to answer (a label, a screen, "
    'an object, where the user is), add "look": true and say in "short" what to point the camera '
    "at. The camera opens on the watch and the photo comes back as the user's next message. Ask "
    "only when a photo is needed; never when one came with this message."
)
# Whole in itself: a session begun before the watch had a camera, or before
# the bridge knew of one, has never had the words above.
LOOK_REMINDER = (
    '(The watch has a camera. When you need to see something to answer, do not just ask in words: '
    'add "look": true and say in "short" what to point the camera at. The camera then opens by '
    "itself and the photo comes back as the next message.)"
)
WEATHER = ("clear", "cloudy", "rain", "snow", "storm", "fog")

# Moments (docs/charm.md §5.2): a triage the bridge starts on a raise.
MOMENT_TIMEOUT_S = 180.0
MOMENT_CONVERSATION = "charm:moments"
SWEEP_SCRIPT = Path(__file__).resolve().parent / "scripts" / "charm-sweep.sh"
MOMENT_PROMPTS = {
    "morning": (
        "The user has just looked at their watch for the first time today. Prepare a morning "
        "brief as cards, three at most, most important first: what today holds (their first "
        "commitments, if a calendar is listed), anything waiting on them (blocked tasks, review "
        "requests, mail that needs a reply), and one card for the weather, titled with today's "
        "high and conditions and saying in the body what to expect or wear. If only the weather "
        'is known, return just that card. Start each dedupe_key with "brief:" and today\'s date.'
    ),
    "return": (
        "The user has just looked at their watch after several hours away. Return only what "
        "changed or is waiting on them that they would want to know now, two cards at most. "
        "Ordinary weather is not a card. Usually there is nothing, and an empty list is right."
    ),
}
MOMENT_CONTRACT = (
    "\n\nJudge only the facts below; a source that says \"not signed in\" is unavailable, so do "
    "not try to reach it or mention it. Answer with only this JSON object and nothing else:\n"
    '{"type": "charm.triage", "items": [{"dedupe_key": "stable-id", "urgency": "glance", '
    '"title": "at most 60 characters", "body": "at most 200 characters, plain text", '
    '"actions": ["done"]}]}\n'
    'With nothing worth a card, answer {"type": "charm.triage", "items": []}.\n'
    "If one answer from the user would let you do something useful for them, you may ask instead "
    'of tell: give one item "kind": "question", with the question as its title and, as "actions", '
    "up to two answers of at most 10 characters each."
    "\n\nFacts gathered just now:\n"
)


async def _sweep_facts() -> str:
    """What a sweep looks at, from the script the cron sweeps also run."""
    try:
        process = await asyncio.create_subprocess_exec(
            "bash", str(SWEEP_SCRIPT), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL
        )
        output, _ = await asyncio.wait_for(process.communicate(), 60.0)
    except (OSError, asyncio.TimeoutError):
        logger.warning("[charm] could not gather the facts for a moment", exc_info=True)

        return "(nothing could be gathered)"

    return output.decode("utf-8", "replace")[:6000]


async def _ignore_events(_kind: str, _payload: Dict[str, Any]) -> None:
    """A moment's turn has nobody to ask: approvals and questions go unanswered."""

# The reply to a recording with no speech in it.
NOT_HEARD = "Didn't catch that."

ACTION_TO_CHOICE = {"approve": "once", "deny": "deny"}


def _widget(raw: Any) -> Optional[Dict[str, str]]:
    """A reply's widget as the watch expects it, or None for anything else.

    The watch draws two kinds. What the model sends is cut to what fits, and a
    widget without its figure is dropped: the caption is shown in its place.
    """
    if not isinstance(raw, dict):
        return None

    def field(key: str, limit: int) -> str:
        value = raw.get(key)
        return str(value).strip()[:limit] if isinstance(value, (str, int, float)) else ""

    if raw.get("kind") == "weather" and any(c.isdigit() for c in field("temp", 8)):
        condition = field("condition", 12).lower()
        widget = {
            "kind": "weather",
            "temp": field("temp", 8),
            "condition": condition if condition in WEATHER else "cloudy",
        }
        for key, limit in (("high", 8), ("low", 8), ("place", 40)):
            if field(key, limit):
                widget[key] = field(key, limit)
        return widget

    if raw.get("kind") == "stat" and field("value", 10):
        widget = {"kind": "stat", "value": field("value", 10)}
        if field("label", 44):
            widget["label"] = field("label", 44)
        return widget

    return None


def _short_and_full(reply: str) -> Optional[Tuple[str, str, Dict[str, Any]]]:
    """The short and full answers from a model's reply, with the object they
    came in (for its widget and watches), or None if the reply has no answers.

    Models do not always return the bare JSON object they were asked for. They
    write the answer out first and then the object, fence it in Markdown, or put
    real line breaks inside its strings. So this takes the last object anywhere
    in the reply that has both fields, and reads it leniently.
    """
    decoder = json.JSONDecoder(strict=False)
    found = None
    start = reply.find("{")
    while start != -1:
        try:
            response, _ = decoder.raw_decode(reply, start)
        except ValueError:
            response = None
        if isinstance(response, dict) and all(
            isinstance(response.get(key), str) and response[key].strip() for key in ("short", "full")
        ):
            found = (response["short"].strip(), response["full"].strip(), response)
        start = reply.find("{", start + 1)
    return found


def _when(remind: Dict[str, Any], now: float) -> Optional[float]:
    """The time a reminder is for, in epoch seconds, or None if it names none.
    "at" is the user's own time, as this machine keeps it."""
    minutes = remind.get("in_minutes")

    if isinstance(minutes, (int, float)) and not isinstance(minutes, bool) and 0 < minutes <= 366 * 24 * 60:
        return now + float(minutes) * 60

    try:
        at = datetime.datetime.fromisoformat(str(remind.get("at") or "").strip().replace("Z", ""))
    except ValueError:
        return None

    # A time with an offset is that moment; one without is local.
    return at.timestamp()


def _keep_inbox(response: Dict[str, Any], now: Optional[float] = None) -> None:
    """Keep the reminders, lists and notes a reply asked for (store.py, "The voice inbox")."""
    now = time.time() if now is None else now
    remind = response.get("remind")

    if isinstance(remind, dict) and str(remind.get("what") or "").strip():
        at = _when(remind, now)

        if at is None:
            logger.warning("[charm] a reminder with no time it can be kept for: %r", remind)
        else:
            # One for a moment just gone is for now.
            kept = store.add_reminder(str(remind["what"]), max(at, now), now)
            logger.info("[charm] reminder kept: %s", kept and kept["what"])

    unremind = response.get("unremind")

    if isinstance(unremind, str) and unremind.strip():
        logger.info("[charm] dropped %d reminder(s) matching %r", len(store.remove_reminders(unremind)), unremind)

    change = response.get("list")

    if isinstance(change, dict) and str(change.get("name") or "").strip():
        held = store.change_list(change["name"], change.get("add"), change.get("remove"), change.get("clear") is True)
        logger.info("[charm] list %r: %s", change["name"], f"{len(held[1])} item(s)" if held else "not kept")

    note = response.get("note")

    if isinstance(note, str) and note.strip():
        store.add_note(note, now)

    unnote = response.get("unnote")

    if isinstance(unnote, str) and unnote.strip():
        logger.info("[charm] dropped %d note(s) matching %r", len(store.remove_notes(unnote)), unnote)


# The most of what is kept that goes with a turn. It is sent every time.
KEPT_CHARS = 900


def _kept_for_the_agent(now: Optional[float] = None) -> str:
    """One line for the agent: the time, and what the voice inbox holds."""
    now = time.time() if now is None else now
    local = time.localtime(now)
    parts = [time.strftime("It is %A %d %B %Y, %H:%M.", local)]
    reminders = store.load_reminders()

    if reminders:
        soon = "; ".join(f"{r['what']} ({time.strftime('%a %d %b %H:%M', time.localtime(float(r['at'])))})" for r in reminders[:8])
        parts.append(f"Reminders set: {soon}{' and more' if len(reminders) > 8 else ''}.")

    for name, items in store.load_lists().items():
        parts.append(f"The {name} list: {', '.join(items)}.")

    notes = store.load_notes()

    if notes:
        parts.append("Notes kept, newest first: " + "; ".join(str(n["text"]) for n in reversed(notes[-6:])) + ".")

    return "(" + protocol.clamp_text(" ".join(parts), KEPT_CHARS) + ")"


class Transport(Protocol):
    async def recv(self) -> Optional[Tuple[str, Any]]:
        """('text', str) | ('bytes', bytes) | None when closed."""

    async def send_text(self, text: str) -> None: ...

    async def send_bytes(self, data: bytes) -> None: ...

    async def close(self, code: int = 1000) -> None: ...


class Device:
    """One connected charm."""

    def __init__(self, device_id: str, transport: Transport, version: int = protocol.VERSION) -> None:
        self.id = device_id
        self.transport = transport
        self.version = version
        self.state: Dict[str, Any] = {"raised": False, "dnd": False, "battery": None, "charging": False}
        self.sent_cards: set = set()
        self.ptt: Optional[bytearray] = None
        self.snap: Optional[bytearray] = None
        self.images: List[bytes] = []
        self.turn: Optional[asyncio.Task] = None
        self.speech: Optional[asyncio.Task] = None
        self.say_parts = False
        self.camera = False
        self.lock = asyncio.Lock()

    async def send(self, kind: str, **fields: Any) -> None:
        async with self.lock:
            await self.transport.send_text(protocol.encode(kind, **fields))

    async def send_raw(self, text: str) -> None:
        async with self.lock:
            await self.transport.send_text(text)

    async def send_stream(self, stream: int, data: bytes) -> None:
        async with self.lock:
            await self.transport.send_bytes(protocol.tag(stream, data))


class Bridge:
    def __init__(
        self,
        hermes: HermesPort,
        gate: Gate,
        *,
        device_tokens: Optional[Dict[str, str]] = None,
        accent: str = "#7C5CFF",
        require_token: bool = True,
        facts: Callable[[], Awaitable[str]] = _sweep_facts,
        voices: Optional[Voices] = None,
        models: Optional[List[Dict[str, Any]]] = None,
        context: Optional[Context] = None,
    ) -> None:
        self.hermes = hermes
        # The models a device may move its conversation between (§4.3);
        # `models` is the list to offer in place of what the host reports.
        self.models = Models(hermes, models)
        hermes.session_model = self._session_model
        # What each conversation's session has been told, and when it last spoke.
        self.context = context or Context()
        # The voices a device may choose between; None is Hermes's voice only.
        self.voices = voices
        self.gate = gate
        self.device_tokens = device_tokens or {}
        self.accent = accent
        self.require_token = require_token
        self._facts = facts
        # The moment being prepared, if one is. One at a time, across devices.
        self._moment: Optional[asyncio.Task] = None
        self.devices: Dict[str, Device] = {}
        self._background: Optional[asyncio.Task] = None
        # Cards are routed to approvals by the gate's card id.
        self._card_refs: Dict[str, Dict[str, Any]] = {}
        # Per device id, not per connection: each survives a reconnect.
        # A question the agent is halted on, waiting for this device's answer.
        self._questions: Dict[str, Dict[str, Any]] = {}
        # A card the person asked to talk about; the next turn is about it.
        self._follow_ups: Dict[str, Dict[str, Any]] = {}
        # The task waiting on this device's current turn, if any.
        self._waiting: Dict[str, Optional[asyncio.Task]] = {}

    # ── Lifecycle ────────────────────────────────────────────────────────

    def start(self) -> None:
        """Start the inbox and housekeeping loop on the running event loop."""
        if self._background is None or self._background.done():
            self._background = asyncio.create_task(self._loop(), name="charm-bridge")

    async def stop(self) -> None:
        if self._background is not None:
            self._background.cancel()
        await self.hermes.close()

    async def _loop(self) -> None:
        last_housekeeping = 0.0

        while True:
            try:
                await self.drain_inbox()

                if time.monotonic() - last_housekeeping > HOUSEKEEPING_S:
                    last_housekeeping = time.monotonic()
                    await self.housekeeping()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning("[charm] bridge loop iteration failed", exc_info=True)

            await asyncio.sleep(INBOX_POLL_S)

    async def drain_inbox(self) -> None:
        for item in store.take_all():
            if item.get("revoke"):
                await self.revoke_key(str(item["revoke"]))
            else:
                try:
                    await self.propose(Proposal.from_dict(item))
                except (TypeError, ValueError):
                    logger.warning("[charm] dropping malformed proposal %r", item)

    async def housekeeping(self) -> None:
        for card_id in self.gate.expire():
            await self._broadcast_revoke(card_id)

        # An unanswered question holds the whole conversation: every later
        # turn queues behind it on the host. Let it go after a while.
        now = time.monotonic()

        for device_id, question in list(self._questions.items()):
            if now - float(question.get("at") or now) > QUESTION_TIMEOUT_S:
                del self._questions[device_id]
                await self._give_up_question(device_id, question, "no answer in time")

        # A reminder whose time has come is a card, now.
        for reminder in store.take_due_reminders():
            await self.propose(
                Proposal(
                    title="Reminder",
                    body=str(reminder["what"]),
                    urgency="now",
                    actions=("done", "snooze"),
                    source=REMINDER_SOURCE,
                    dedupe_key=f"remind:{reminder['id']}",
                )
            )

        if self.gate.release_digest():
            for device in self.devices.values():
                if device.state.get("raised"):
                    await self.flush(device)

    # ── Proposals ────────────────────────────────────────────────────────

    def _any_dnd(self) -> bool:
        return any(d.state.get("dnd") for d in self.devices.values())

    async def propose(self, proposal: Proposal) -> Optional[Dict[str, Any]]:
        decision = self.gate.submit(proposal, dnd=self._any_dnd())

        if decision.card is None:
            logger.info("[charm] dropped %r: %s", proposal.title, decision.reason)
            return None

        card = decision.card

        # A card for a watch is the watch coming true, which ends it.
        if proposal.dedupe_key.startswith("watch:"):
            store.remove_watch(proposal.dedupe_key[len("watch:"):])

        if proposal.ref:
            self._card_refs[card["id"]] = {"kind": proposal.kind, **proposal.ref}

        for device in list(self.devices.values()):
            if card["tier"] == "now" or (card["tier"] == "glance" and device.state.get("raised")):
                await self._deliver(device, card)

        return card

    # ── Moments ──────────────────────────────────────────────────────────

    def _maybe_moment(self) -> None:
        """A device was just raised. Start a triage if the gate calls it a moment."""
        if self._moment is not None and not self._moment.done():
            return

        kind = self.gate.moment()

        if kind:
            self._moment = asyncio.create_task(self._run_moment(kind), name=f"charm-moment-{kind}")

    async def _run_moment(self, kind: str) -> None:
        """Ask the agent what this moment deserves, and put its cards to the gate.

        The person is looking at the watch, so a card held for the digest would
        miss the point: those become glance cards, which a raised device shows.
        """
        try:
            prompt = MOMENT_PROMPTS[kind] + MOMENT_CONTRACT + await self._facts()
            reply = await asyncio.wait_for(
                self.hermes.run_turn(MOMENT_CONVERSATION, prompt, [], _ignore_events), MOMENT_TIMEOUT_S
            )
        except (HermesError, asyncio.TimeoutError, ConnectionError) as exc:
            logger.warning("[charm] %s moment failed: %s", kind, exc)
            return

        is_triage, proposals = triage.parse(reply, source=f"moment:{kind}")

        if not is_triage:
            logger.warning("[charm] %s moment did not answer with triage", kind)
            return

        logger.info("[charm] %s moment proposed %d card(s)", kind, len(proposals))

        for proposal in proposals:
            if proposal.urgency == "digest":
                proposal.urgency = "glance"

            await self.propose(proposal)

    async def revoke_key(self, dedupe_key: str) -> None:
        for card_id in self.gate.revoke_key(dedupe_key):
            await self._broadcast_revoke(card_id)

    async def _broadcast_revoke(self, card_id: str) -> None:
        self._card_refs.pop(card_id, None)

        for device in list(self.devices.values()):
            if card_id in device.sent_cards:
                device.sent_cards.discard(card_id)
                await self._safe(device.send("card.revoke", id=card_id))

    async def _deliver(self, device: Device, card: Dict[str, Any]) -> None:
        if card["id"] in device.sent_cards:
            return

        device.sent_cards.add(card["id"])
        await self._safe(device.send_raw(protocol.card_frame(card)))
        self.gate.mark(card["id"], "delivered")

    async def flush(self, device: Device) -> None:
        tiers = ("now", "glance") if device.state.get("raised") else ("now",)

        for card in self.gate.pending(tiers):
            await self._deliver(device, card)

    # ── A device connection ──────────────────────────────────────────────

    async def serve(self, transport: Transport) -> None:
        self.start()

        try:
            first = await asyncio.wait_for(transport.recv(), HELLO_TIMEOUT_S)
        except asyncio.TimeoutError:
            await transport.close(4408)
            return

        device = await self._handshake(transport, first)

        if device is None:
            return

        try:
            await self._session(device)
        finally:
            if self.devices.get(device.id) is device:
                del self.devices[device.id]
            for task in (device.turn, device.speech):
                if task is not None and not task.done():
                    task.cancel()
            logger.info("[charm] %s disconnected", device.id)

    async def _handshake(self, transport: Transport, first: Any) -> Optional[Device]:
        async def refuse(reason: str, code: int) -> None:
            try:
                await transport.send_text(protocol.encode("error", code=reason, message=reason))
            finally:
                await transport.close(code)

        if not first or first[0] != "text":
            await refuse("expected hello", 4400)
            return None

        try:
            kind, hello = protocol.decode(first[1])
        except protocol.ProtocolError as exc:
            await refuse(str(exc), 4400)
            return None

        if kind != "hello":
            await refuse("expected hello", 4400)
            return None

        version = int(hello.get("v") or 0)
        if version not in (1, protocol.VERSION):
            await refuse(f"protocol version {hello.get('v')} unsupported; bridge speaks {protocol.VERSION}", 4426)
            return None

        device_id = protocol.opt_str(hello, "device_id", 64) or ""

        if device_id not in self.device_tokens:
            # Paired after this bridge started (`polyflow_agents_push charm pair`).
            devices = store.load_config().get("devices") or {}
            self.device_tokens.update({did: str(d.get("token") or "") for did, d in devices.items()})

        expected = self.device_tokens.get(device_id)
        presented = str(hello.get("token") or "")

        if self.require_token and not (expected and hmac.compare_digest(expected, presented)):
            await refuse("unknown device or bad token", 4401)
            return None

        old = self.devices.get(device_id)

        if old is not None:
            await self._safe(old.transport.close(4409))

        device = Device(device_id or "anonymous", transport, version)
        device.state.update(
            {
                "battery": hello.get("battery"),
                "charging": bool(hello.get("charging")),
                "fw": protocol.opt_str(hello, "fw", 32),
            }
        )
        # It can play a reply's speech as several clips, one after the other.
        device.say_parts = bool(hello.get("say_parts"))
        # It can take a photo when the agent asks to see something.
        device.camera = bool(hello.get("camera"))
        self.devices[device.id] = device
        logger.info("[charm] %s connected (fw %s)", device.id, device.state.get("fw"))

        # The voices on offer, and this device's choice ("" is the host's own).
        offered = await self.voices.offered() if self.voices else []
        chosen = self.voices.chosen(device.id) if self.voices else ""
        models = await self.models.offered()
        model = self.models.chosen(device.id)
        await device.send(
            "welcome",
            v=version,
            device_id=device.id,
            server_time=int(time.time()),
            accent=self.accent,
            voices=offered,
            voice=chosen if any(v["id"] == chosen for v in offered) else "",
            models=models,
            model=model if any(m["id"] == model for m in models) else "",
        )
        await self.flush(device)

        return device

    async def _session(self, device: Device) -> None:
        while True:
            message = await device.transport.recv()

            if message is None:
                return

            try:
                if message[0] == "text":
                    kind, frame = protocol.decode(message[1])
                    await self._on_frame(device, kind, frame)
                else:
                    stream, payload = protocol.split_binary(message[1])
                    self._on_bytes(device, stream, payload)
            except protocol.ProtocolError as exc:
                await self._safe(device.send("error", code="protocol", message=str(exc)))

    def _on_bytes(self, device: Device, stream: int, payload: bytes) -> None:
        if stream == protocol.BIN_PTT_AUDIO and device.ptt is not None:
            if len(device.ptt) + len(payload) <= protocol.PTT_MAX_BYTES:
                device.ptt += payload
        elif stream == protocol.BIN_SNAP_JPEG and device.snap is not None:
            if len(device.snap) + len(payload) <= protocol.SNAP_MAX_BYTES:
                device.snap += payload
        else:
            raise protocol.ProtocolError("unexpected binary frame")

    async def _on_frame(self, device: Device, kind: str, frame: Dict[str, Any]) -> None:
        if kind == "ping":
            await device.send("pong", t=frame.get("t"))

        elif kind == "state":
            was_raised = bool(device.state.get("raised"))
            for key in ("raised", "dnd", "charging"):
                if key in frame:
                    device.state[key] = bool(frame[key])
            if "battery" in frame:
                device.state["battery"] = frame["battery"]
            if device.state.get("raised") and not was_raised:
                await self.flush(device)
                self._maybe_moment()

        elif kind == "ptt.start":
            if device.turn is not None and not device.turn.done():
                await device.send("error", code="busy", message="a turn is already running")
                return
            self._stop_speech(device)
            device.ptt = bytearray()
            await device.send("turn", state="listening")

        elif kind == "ptt.cancel":
            device.ptt = None
            await device.send("turn", state="done")

        elif kind == "ptt.end":
            pcm, device.ptt = device.ptt, None
            if pcm is None:
                return
            if len(pcm) < protocol.PTT_SAMPLE_RATE * 2 // 4:  # under 250 ms
                await device.send("turn", state="done", text="")
                return
            device.turn = asyncio.create_task(self._voice_turn(device, bytes(pcm)))

        elif kind == "say.stop":
            self._stop_speech(device)

        elif kind == "voice.set":
            await self._set_voice(device, protocol.opt_str(frame, "voice", 32) or "")

        elif kind == "model.set":
            await self._set_model(device, protocol.opt_str(frame, "model", 96) or "")

        elif kind == "snap.start":
            device.snap = bytearray()

        elif kind == "snap.end":
            jpeg, device.snap = device.snap, None
            if jpeg:
                device.images.append(bytes(jpeg))
                device.images = device.images[-3:]
                await device.send("snap.ok", bytes=len(jpeg), queued=len(device.images))

        elif kind == "text":
            # A typed turn: the emulator's keyboard, or a canned reply on device.
            if device.turn is None or device.turn.done():
                text = protocol.clamp_text(frame.get("text"), 2000)
                device.turn = asyncio.create_task(self._run_turn(device, text))

        elif kind == "card.seen":
            for card_id in frame.get("ids") or []:
                self.gate.mark(str(card_id), "seen")

        elif kind == "card.action":
            await self._card_action(device, str(frame.get("id") or ""), str(frame.get("action") or ""), frame)

        else:
            raise protocol.ProtocolError(f"unknown frame type {kind!r}")

    # ── Turns ────────────────────────────────────────────────────────────

    async def _voice_turn(self, device: Device, pcm: bytes) -> None:
        await device.send("turn", state="thinking")

        try:
            text = await self.hermes.transcribe(pcm_to_wav(pcm, protocol.PTT_SAMPLE_RATE))
        except Exception as exc:
            logger.warning("[charm] transcription failed", exc_info=True)
            await device.send("turn", state="error", text=f"Couldn't hear that ({type(exc).__name__}).")
            return

        if not text:
            # Silence, or nothing the transcriber took for speech. Say so, as a
            # reply: a watch that goes back to its face looks like it did not
            # hear the press.
            await device.send("turn", state="speaking", text=NOT_HEARD)
            device.speech = asyncio.create_task(self._speak(device, NOT_HEARD))
            return

        await self._run_turn(device, text)

    async def _run_turn(self, device: Device, text: str) -> None:
        await device.send("turn", state="thinking", heard=protocol.clamp_text(text, 190))
        prompt = text

        # While the agent is halted on a question, what is said next is the
        # answer, whether or not the card was tapped first. Held by device id,
        # not on the connection, so a reconnect does not forget it.
        question = self._questions.pop(device.id, None)

        if question is not None and await self._answer_question(device, question, text):
            return

        follow_up = self._follow_ups.pop(device.id, None)

        if follow_up and follow_up.get("question"):
            prompt = (
                f"(You asked the user on their watch: \"{follow_up.get('title')}\" {follow_up.get('body')}\n"
                f"Their answer follows. Act on it if you can, and tell them what you did.)\n{text}"
            )
        elif follow_up:
            prompt = f"(About the card \"{follow_up.get('title')}\": {follow_up.get('body')})\n{text}"

        watches = store.load_watches()

        if watches:
            listed = "; ".join(str(w["what"]) for w in watches)
            prompt = f"(You are already watching for the user: {listed})\n{prompt}"

        prompt = f"{_kept_for_the_agent()}\n{prompt}"

        images, device.images = device.images, []

        await self._await_reply(
            device,
            lambda listener: self._ask(
                self._conversation(device), prompt, images, listener, camera=device.camera, seen=bool(images)
            ),
        )

    async def _ask(
        self,
        conversation: str,
        prompt: str,
        images: List[bytes],
        listener: TurnListener,
        *,
        camera: bool = False,
        seen: bool = False,
    ) -> str:
        """One turn, with the instructions in full only if its session has not
        had them, in a new session if the last turn was hours ago."""
        if self.context.stale(conversation):
            await self.hermes.start_over(conversation)

        # Opened first: the host may have lost the session, and a new one has
        # been told nothing.
        session = await self.hermes.open_session(conversation)
        # Which instructions these are: a session told an older set is told again.
        told = hashlib.sha1((RESPONSE_FORMAT + (LOOK_FORMAT if camera else "")).encode()).hexdigest()[:12]
        instruct = not self.context.instructed(conversation, session, told)
        form = RESPONSE_FORMAT if instruct else RESPONSE_REMINDER

        # Not with a photo: the agent has what it would ask for.
        if camera and not seen:
            form = f"{form}\n{LOOK_FORMAT if instruct else LOOK_REMINDER}"

        reply = await self.hermes.run_turn(conversation, f"{form}\n\nUser request:\n{prompt}", images, listener)
        self.context.replied(conversation, session, instructed=instruct, form=told)

        return reply

    def _keep_watches(self, response: Dict[str, Any]) -> None:
        """Start or end the watches a reply asked for (store.py, "Watches")."""
        watch = response.get("watch")

        if isinstance(watch, dict) and str(watch.get("what") or "").strip():
            kept = store.add_watch(str(watch["what"]), watch.get("days"))
            logger.info("[charm] watching: %s", kept and kept["what"])

        unwatch = response.get("unwatch")

        if isinstance(unwatch, str) and unwatch.strip():
            ended = store.remove_watch(matching=unwatch)
            logger.info("[charm] stopped %d watch(es) matching %r", len(ended), unwatch)

    def _conversation(self, device: Device) -> str:
        return f"charm:{device.id}"

    async def _await_reply(self, device: Device, wait: Callable[[TurnListener], Awaitable[str]]) -> None:
        """Wait for a turn's reply, then show and speak it.

        The wait is registered against the device id while it runs, so a
        question answered meanwhile knows the reply already has a taker.
        """
        task = asyncio.current_task()
        self._waiting[device.id] = task

        try:
            reply = await wait(self._listener(device))
        except (HermesError, asyncio.TimeoutError, ConnectionError) as exc:
            logger.warning("[charm] turn failed: %s", exc)
            await self._safe(device.send("turn", state="error", text="The agent didn't answer. Try again?"))
            return
        finally:
            if self._waiting.get(device.id) is task:
                del self._waiting[device.id]

        parts = _short_and_full(reply)
        widget = None
        look = False
        if parts:
            short, full, response = parts
            widget = _widget(response.get("widget"))
            # The agent wants to see something: the watch opens its camera.
            look = device.camera and response.get("look") is True
            self._keep_watches(response)
            _keep_inbox(response)
        else:
            logger.warning("[charm] agent did not return a valid short and full response")
            self.context.misread(self._conversation(device))
            short = "I couldn't prepare a short answer. Tap Show more for the response."
            full = reply

        if device.version == 1:
            await device.send("turn", state="speaking", text=protocol.clamp_text(full, 600))
            spoken = full
        else:
            spoken = protocol.clamp_text(short, 160)
            extra: Dict[str, Any] = {"widget": widget} if widget else {}
            if look:
                extra["look"] = True
            await device.send("turn", state="speaking", text=spoken, full_text=full, **extra)
        device.speech = asyncio.create_task(self._speak(device, spoken))

    def _listener(self, device: Device) -> TurnListener:
        async def listener(kind: str, payload: Dict[str, Any]) -> None:
            if kind == "approval":
                await self.propose(
                    Proposal(
                        title=protocol.approval_title(payload.get("description")),
                        body=str(payload.get("command") or payload.get("description") or "A command needs approval"),
                        urgency="now",
                        kind="approval",
                        actions=("approve", "deny"),
                        dedupe_key=f"approval:{payload.get('request_id')}",
                        source="approval",
                        ref={"request_id": payload.get("request_id"), "session_id": payload.get("session_id")},
                    )
                )
            elif kind == "clarify":
                request_id = str(payload.get("request_id") or "")
                card = await self.propose(
                    Proposal(
                        title="Question",
                        body=str(payload.get("question") or "The agent has a question"),
                        urgency="now",
                        kind="clarify",
                        actions=("more",),
                        dedupe_key=f"clarify:{request_id}",
                        source="clarify",
                        ref={"request_id": request_id},
                    )
                )
                self._questions[device.id] = {
                    "request_id": request_id,
                    "card_id": card["id"] if card else None,
                    "at": time.monotonic(),
                }
            elif kind == "status":
                status = protocol.clamp_text(payload.get("text"), 80)
                if status:
                    current = self.devices.get(device.id) or device
                    await self._safe(current.send("turn", state="thinking", status=status))

        return listener

    async def _answer_question(self, device: Device, question: Dict[str, Any], answer: str) -> bool:
        """Give a halted turn its answer. False if the question had already gone.

        If the turn that asked is still being waited on, it speaks the reply.
        If not (the device dropped while the agent was halted), this waits for
        the reply instead, so it is not lost.
        """
        try:
            await self.hermes.respond_clarify(str(question.get("request_id")), answer)
        except Exception as exc:
            # Answered elsewhere, timed out on the host, or lost in a restart:
            # what was said is then simply a new turn.
            logger.info("[charm] question %s no longer waiting (%s); treating it as a new turn", question.get("request_id"), exc)
            await self._retire_question_card(question)
            return False

        await self._retire_question_card(question)
        waiting = self._waiting.get(device.id)

        if waiting is not None and not waiting.done():
            await device.send("turn", state="thinking", status="Got it")
            return True

        await self._await_reply(device, lambda listener: self.hermes.continue_turn(self._conversation(device), listener))
        return True

    async def _give_up_question(self, device_id: str, question: Dict[str, Any], why: str) -> None:
        """Let a halted turn carry on without an answer."""
        try:
            await self.hermes.respond_clarify(str(question.get("request_id")), NO_ANSWER)
            logger.info("[charm] question %s for %s: %s; told the agent there is no answer", question.get("request_id"), device_id, why)
        except Exception as exc:
            logger.info("[charm] question %s already gone (%s)", question.get("request_id"), exc)

        await self._retire_question_card(question)

    async def _retire_question_card(self, question: Dict[str, Any]) -> None:
        card_id = question.get("card_id")

        if card_id:
            self.gate.mark(str(card_id), "acted")
            await self._broadcast_revoke(str(card_id))

    async def _set_voice(self, device: Device, voice: str) -> None:
        """The device chose a voice ("" for the host's own). Say a line in it."""
        offered = await self.voices.offered() if self.voices else []

        if voice and not any(v["id"] == voice for v in offered):
            await device.send("error", code="voice", message="That voice is not available")
            await device.send("voice", voice=self.voices.chosen(device.id) if self.voices else "")
            return

        if self.voices:
            self.voices.choose(device.id, voice)
        logger.info("[charm] %s chose voice %s", device.id, voice or "(host default)")
        await device.send("voice", voice=voice)

        # A sample, unless he is in the middle of a turn.
        if device.turn is None or device.turn.done():
            self._stop_speech(device)
            device.speech = asyncio.create_task(self._speak(device, SAMPLE, ends_turn=False))

    def _session_model(self, conversation: str) -> Optional[Tuple[str, str]]:
        """The model a watch's conversation was moved to, for the host to put
        back when it opens that session afresh."""
        if not conversation.startswith("charm:"):
            return None

        chosen = self.models.chosen(conversation[len("charm:") :])

        return split_id(chosen) if chosen else None

    async def _set_model(self, device: Device, model: str) -> None:
        """The device chose a model ("" for the host's own): move its
        conversation there. The host has the last word, and the device is
        told which model it is on either way."""
        offered = await self.models.offered()
        before = self.models.chosen(device.id)
        before = before if any(m["id"] == before for m in offered) else ""
        target = model or self.models.own()
        problem = ""

        if model and not any(m["id"] == model for m in offered):
            problem = "That model is not available"
        elif target:
            try:
                problem = await self.hermes.set_model(self._conversation(device), *split_id(target))
            except Exception:
                logger.warning("[charm] could not switch %s to %s", device.id, target, exc_info=True)
                problem = "Couldn't switch models"

        if problem:
            await device.send("model", model=before, error=protocol.clamp_text(problem, 60))
            return

        self.models.choose(device.id, model)
        logger.info("[charm] %s chose model %s", device.id, model or "(host default)")
        await device.send("model", model=model)

    async def _clips(self, device: Device, text: str) -> AsyncIterator[Tuple[str, bytes, bool]]:
        """The speech for one run of text as (mime, audio, whether it is the
        last): in the device's chosen voice, or failing that in Hermes's. A
        streamed voice comes as many short clips, any other as one."""
        voice = self.voices.chosen(device.id) if self.voices else ""
        started = False

        if voice:
            try:
                if device.say_parts and self.voices.streams(voice):
                    # Closed here and now if the speech is cut off, not whenever
                    # the generator happens to be collected.
                    async with contextlib.aclosing(self.voices.stream(text, voice)) as stream:
                        async for sound, last in stream:
                            started = True
                            yield "audio/wav", pcm_to_wav(sound, STREAM_RATE), last
                    if started:
                        return
                else:
                    spoken = await self.voices.speak(text, voice)
                    if spoken:
                        yield spoken[0], spoken[1], True
                        return
            except Exception:
                logger.warning("[charm] voice %s failed; using the host's", voice, exc_info=True)
                if started:
                    return  # half a sentence was heard: do not say it again

        spoken = await self.hermes.speak(text)
        if spoken:
            yield spoken[0], spoken[1], True

    async def _speak(self, device: Device, text: str, *, ends_turn: bool = True) -> None:
        """Say it. To a device that takes speech in parts, sentence by
        sentence: the first is heard as soon as it is synthesized, and each
        of the rest is ready before the one before it has finished playing.
        A streamed voice is sent in shorter parts still, as its sound is made."""
        text = text[:1200]
        voice = self.voices.chosen(device.id) if self.voices else ""
        streamed = bool(voice) and self.voices.streams(voice)
        parts = protocol.speech_parts(text, streamed=streamed) if device.say_parts else [text]
        started = time.monotonic()
        sent = 0
        more = False

        for index, part in enumerate(parts):
            heard = False

            try:
                async with contextlib.aclosing(self._clips(device, part)) as clips:
                    async for mime, audio, last in clips:
                        if sent == 0:
                            logger.info("[charm] %s: first speech after %.1fs (%d parts)", device.id, time.monotonic() - started, len(parts))
                        await device.send("say.start", mime=mime, bytes=len(audio), part=sent)
                        for offset in range(0, len(audio), protocol.SAY_CHUNK_BYTES):
                            await device.send_stream(protocol.BIN_SAY_AUDIO, audio[offset : offset + protocol.SAY_CHUNK_BYTES])
                        more = not last or index < len(parts) - 1
                        await device.send("say.end", more=more)
                        sent += 1
                        heard = True
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning("[charm] speech failed; caption only", exc_info=True)
                heard = False

            if not heard:
                break

        if more:
            # It broke off with the device still waiting: a moment of silence, marked as the last.
            silence = pcm_to_wav(bytes(640))
            await device.send("say.start", mime="audio/wav", bytes=len(silence), part=sent)
            await device.send_stream(protocol.BIN_SAY_AUDIO, silence)
            await device.send("say.end", more=False)

        if ends_turn:
            # Also the end of the speech, for a device still waiting on a part.
            await device.send("turn", state="done")

    def _stop_speech(self, device: Device) -> None:
        if device.speech is not None and not device.speech.done():
            device.speech.cancel()

    # ── Card actions ─────────────────────────────────────────────────────

    async def _question_action(self, device: Device, card_id: str, action: str, ref: Dict[str, Any], frame: Dict[str, Any]) -> None:
        """A button on a question card.

        `more` with a typed answer answers it; `more` alone means "I'll say
        it", and the question stays pending until the next push-to-talk.
        Dismissing it tells the agent there is no answer, so the turn is not
        left halted behind a card nobody will see again.
        """
        request_id = str(ref.get("request_id") or "")
        owner = next((did for did, q in self._questions.items() if q.get("request_id") == request_id), None)
        question = self._questions.get(owner) if owner else {"request_id": request_id, "card_id": card_id}

        if action == "more":
            answer = protocol.clamp_text(frame.get("answer"), 500)

            if answer and question is not None:
                if owner:
                    del self._questions[owner]
                # Its reply may be a whole turn away: not on the frame loop.
                device.turn = asyncio.create_task(self._answer_question(device, question, answer))
            else:
                self.gate.mark(card_id, "acted")
                device.sent_cards.discard(card_id)
                await self._broadcast_revoke(card_id)
            return

        if owner:
            del self._questions[owner]
        await self._give_up_question(owner or device.id, {**(question or {}), "card_id": card_id}, f"card {action}")
        self.gate.mark(card_id, "dismissed" if action == "dismiss" else "acted")

    async def _question_answered(self, device: Device, card: Dict[str, Any], answer: str) -> None:
        """A button on a card the agent asked unprompted.

        A button that is an answer starts a turn with it, so the agent can act
        and the person sees what it did. `more` means "I'll say it": the next
        push-to-talk is the answer.
        """
        self.gate.mark(card["id"], "acted")
        await self._broadcast_revoke(card["id"])
        self._follow_ups[device.id] = {"title": card.get("title"), "body": card.get("body"), "question": True}

        if answer == "more":
            return

        if device.turn is not None and not device.turn.done():
            await device.send("error", code="busy", message="a turn is already running")
            return

        self._stop_speech(device)
        device.turn = asyncio.create_task(self._run_turn(device, answer))

    async def _card_action(self, device: Device, card_id: str, action: str, frame: Dict[str, Any]) -> None:
        asked = self.gate.card(card_id) or {}

        if asked.get("kind") == "question" and action in (asked.get("actions") or []) and action != "dismiss":
            await self._question_answered(device, asked, action)
            return

        if action not in protocol.CARD_ACTIONS:
            raise protocol.ProtocolError(f"unknown action {action!r}")

        ref = self._card_refs.get(card_id) or {}

        if action in ACTION_TO_CHOICE and ref.get("kind") == "approval":
            try:
                ok = await self.hermes.respond_approval(str(ref.get("request_id")), ACTION_TO_CHOICE[action], ref.get("session_id"))
            except Exception:
                logger.warning("[charm] approval answer failed", exc_info=True)
                ok = False
            if not ok:
                await device.send("error", code="stale", message="That approval was already answered or expired.")
            self.gate.mark(card_id, "acted")
            await self._broadcast_revoke(card_id)
            return

        if ref.get("kind") == "clarify":
            await self._question_action(device, card_id, action, ref, frame)
            return

        if action == "more":
            card = self.gate.mark(card_id, "acted")
            if card:
                self._follow_ups[device.id] = {"title": card.get("title"), "body": card.get("body")}
            await self._broadcast_revoke(card_id)
            return

        event = {"done": "acted", "dismiss": "dismissed", "snooze": "snoozed"}.get(action, "acted")
        self.gate.mark(card_id, event)
        device.sent_cards.discard(card_id)

        for other in self.devices.values():
            if other is not device and card_id in other.sent_cards:
                other.sent_cards.discard(card_id)
                await self._safe(other.send("card.revoke", id=card_id))

    # ── Status ───────────────────────────────────────────────────────────

    def status(self) -> Dict[str, Any]:
        return {
            "protocol": protocol.VERSION,
            "devices": [{"id": d.id, **{k: v for k, v in d.state.items()}} for d in self.devices.values()],
            "gate": self.gate.summary(),
        }

    @staticmethod
    async def _safe(awaitable: Any) -> None:
        try:
            await awaitable
        except Exception:
            logger.debug("[charm] send to a device failed", exc_info=True)


# ── One bridge per process ───────────────────────────────────────────────────

_bridge: Optional[Bridge] = None


def get_bridge() -> Bridge:
    """The process-wide bridge, built from `config.json` on first use."""
    global _bridge

    if _bridge is None:
        from .context import from_config as context_from_config
        from .hermes import from_config
        from .voices import from_config as voices_from_config

        config = store.load_config()
        tokens = {did: str(d.get("token") or "") for did, d in (config.get("devices") or {}).items()}
        _bridge = Bridge(
            from_config(config),
            Gate(config.get("gate") or {}),
            device_tokens=tokens,
            accent=str(config.get("accent") or "#7C5CFF"),
            require_token=not config.get("insecure_dev", False),
            voices=voices_from_config(config),
            models=config.get("models") if isinstance(config.get("models"), list) else None,
            context=context_from_config(config),
        )

    return _bridge


def reset_bridge() -> None:
    """For tests and for `config.json` changes: the next use rebuilds it."""
    global _bridge
    _bridge = None
