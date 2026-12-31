#!/usr/bin/env python3
"""The charm's host half, without a Hermes or a device (docs/charm.md).

Two parts:

1. **Rules** (stdlib only): the attention gate and the triage parser. These
   are the behaviours that decide whether someone gets interrupted, so each
   rule in gate.py §1–§6 has a case here.
2. **The wire** (needs fastapi + httpx): the real router, loaded by file path
   the way `hermes serve` loads it, driven over a WebSocket with `FakeHermes`
   behind it: hello and auth, cards on raise, a voice turn with speech, an
   approval answered from the device, a hook dropping a card from "another
   process", and a cron triage run that must not become a phone push.

    python3 scripts/charm-check.py
    uv run --with fastapi --with httpx python3 scripts/charm-check.py
"""

from __future__ import annotations

import importlib
import importlib.util
import json
import os
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PLUGIN = REPO / "host" / "polyflow_agents_push"
PREFIX = "/api/plugins/polyflow_agents_push"

HOME = Path(tempfile.mkdtemp(prefix="charm-check-"))
os.environ["HERMES_HOME"] = str(HOME)
os.environ.pop("POLYFLOW_CHARM_HOME", None)

failures: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> None:
    print(f"  {'ok ' if condition else 'FAIL'} {name}" + (f"  ({detail})" if detail and not condition else ""))
    if not condition:
        failures.append(name)


def load_package():
    """The plugin as the synthetic package plugin_api.py builds, so relative
    imports resolve the same way they do under Hermes."""
    name = "polyflow_agents_push_plugin"
    if name not in sys.modules:
        spec = importlib.util.spec_from_file_location(name, PLUGIN / "__init__.py", submodule_search_locations=[str(PLUGIN)])
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)

    return (
        importlib.import_module(f"{name}.charm.gate"),
        importlib.import_module(f"{name}.charm.triage"),
        importlib.import_module(f"{name}.charm.store"),
    )


def fresh_state(store) -> None:
    root = store.ensure_root()
    for item in root.glob("gate.json"):
        item.unlink()
    for item in (root / "inbox").glob("*.json"):
        item.unlink()


def noon(_now: float = 0.0) -> time.struct_time:
    return time.struct_time((2026, 12, 11, 12, 0, 0, 4, 345, 0))


def at(hour: int, minute: int = 0):
    return lambda _now: time.struct_time((2026, 12, 11, hour, minute, 0, 4, 345, 0))


def rules() -> None:
    gate_mod, triage, store = load_package()
    Gate, Proposal = gate_mod.Gate, gate_mod.Proposal
    T = 1_800_000_000.0

    print("gate")
    fresh_state(store)
    g = Gate({"quiet_start": None, "quiet_end": None}, localtime=noon)
    first = g.submit(Proposal(title="Leave now", urgency="now", dedupe_key="k1"), T)
    again = g.submit(Proposal(title="Leave now", urgency="now", dedupe_key="k1"), T + 60)
    check("a proposal becomes a card", first.card is not None and first.tier == "now")
    check("the same dedupe_key is one card", again.tier == "drop" and again.reason == "duplicate")

    expired = g.submit(Proposal(title="Old", dedupe_key="k2", expires_at=T - 1), T)
    check("an expired proposal is dropped", expired.tier == "drop")

    fresh_state(store)
    g = Gate({"quiet_start": None, "quiet_end": None, "budget_per_hour": 2}, localtime=noon)
    tiers = [g.submit(Proposal(title=f"n{i}", urgency="now", dedupe_key=f"n{i}"), T + i).tier for i in range(3)]
    check("the third `now` in an hour is demoted to glance", tiers == ["now", "now", "glance"], str(tiers))
    approval = g.submit(Proposal(title="Approve?", kind="approval", actions=("approve", "deny"), dedupe_key="a1"), T + 5)
    check("approvals are always `now` and outside the budget", approval.tier == "now")
    later = g.submit(Proposal(title="n9", urgency="now", dedupe_key="n9"), T + 3601)
    check("the budget recovers after an hour", later.tier == "now")

    fresh_state(store)
    quiet = {"quiet_start": "22:00", "quiet_end": "07:00"}
    check("the first raise of the morning is the morning brief", Gate(quiet, localtime=at(7, 30)).moment(T) == "morning")
    check("a second raise that morning is an ordinary glance", Gate(quiet, localtime=at(8, 0)).moment(T + 1800) is None)
    check("a raise after hours away is a catch-up", Gate(quiet, localtime=at(13, 0)).moment(T + 5 * 3600) == "return")
    check("a raise soon after is not", Gate(quiet, localtime=at(13, 20)).moment(T + 5 * 3600 + 1200) is None)
    check("a raise in quiet hours is never a catch-up", Gate(quiet, localtime=at(23, 30)).moment(T + 15 * 3600) is None)
    fresh_state(store)
    check("an afternoon first raise is not a morning brief", Gate(quiet, localtime=at(15, 0)).moment(T) is None)
    check("moments can be turned off", Gate({**quiet, "moments": False}, localtime=at(7, 30)).moment(T) is None)

    fresh_state(store)
    g = Gate({"quiet_start": "22:00", "quiet_end": "07:00"}, localtime=at(23, 30))
    quiet = g.submit(Proposal(title="q", urgency="now", dedupe_key="q1"), T)
    q_approval = g.submit(Proposal(title="a", kind="approval", dedupe_key="qa"), T)
    check("quiet hours (across midnight) demote `now` to glance", quiet.tier == "glance" and "quiet" in quiet.reason)
    check("approvals break quiet hours by default", q_approval.tier == "now")
    g_day = Gate({"quiet_start": "22:00", "quiet_end": "07:00"}, localtime=at(12))
    check("quiet hours end", not g_day.in_quiet_hours(T))
    dnd = Gate({"quiet_start": None, "quiet_end": None}, localtime=noon).submit(
        Proposal(title="d", urgency="now", dedupe_key="d1"), T, dnd=True
    )
    check("device DND demotes `now`", dnd.tier == "glance" and dnd.reason == "do not disturb")

    fresh_state(store)
    g = Gate({"quiet_start": None, "quiet_end": None, "snooze_s": 600}, localtime=noon)
    card = g.submit(Proposal(title="g", urgency="glance", dedupe_key="g1"), T).card
    check("a glance card waits in the queue", [c["id"] for c in g.pending(("glance",), T)] == [card["id"]])
    g.mark(card["id"], "snoozed", T)
    check("a snoozed card leaves the queue", g.pending(("glance",), T + 10) == [])
    check("and comes back after the snooze", [c["id"] for c in g.pending(("glance",), T + 601)] == [card["id"]])
    g.mark(card["id"], "dismissed", T + 700)
    check("a dismissed card is gone", g.pending(("glance",), T + 701) == [])
    check("dismissals are counted per source", g.feedback().get("agent", {}).get("dismissed") == 1)

    timed = g.submit(Proposal(title="t", dedupe_key="t1", expires_at=T + 100), T).card
    check("a queued card expires", g.expire(T + 101) == [timed["id"]])
    keyed = g.submit(Proposal(title="r", dedupe_key="rk"), T).card
    check("revoke by key closes the card", g.revoke_key("rk", T) == [keyed["id"]])

    fresh_state(store)
    morning = Gate({"quiet_start": None, "quiet_end": None, "digest_times": ["08:00"]}, localtime=at(7, 59))
    held = morning.submit(Proposal(title="d", urgency="digest", dedupe_key="dg"), T).card
    check("a digest card is held", morning.pending(("glance",), T) == [] and held["tier"] == "digest")
    check("nothing releases before the digest time", morning.release_digest(T) == [])
    after = Gate({"quiet_start": None, "quiet_end": None, "digest_times": ["08:00"]}, localtime=at(8, 1))
    released = after.release_digest(T + 120)
    check("the digest releases into glance at its time", [c["id"] for c in released] == [held["id"]])
    check("and only once per slot", after.release_digest(T + 180) == [])

    fresh_state(store)
    g = Gate({"quiet_start": None, "quiet_end": None, "max_queued": 3}, localtime=noon)
    for i in range(5):
        g.submit(Proposal(title=f"q{i}", dedupe_key=f"cap{i}"), T + i)
    check("the glance queue is bounded, oldest out", [c["title"] for c in g.pending(("glance",), T + 10)] == ["q2", "q3", "q4"])

    p = Proposal(title="x" * 200, actions=("approve", "launch_missiles", "done", "snooze"), urgency="panic")
    check("titles are clamped", len(p.title) <= 60)
    check("unknown actions and urgencies are not shown", p.actions == ("approve", "done") and p.urgency == "glance")

    print("triage")
    good = json.dumps(
        {
            "type": "charm.triage",
            "items": [
                {"title": "Leave in 10", "urgency": "now", "dedupe_key": "cal:1", "expires_at": "2026-12-11T15:30:00-05:00"},
                {"body": "no title"},
            ],
        }
    )
    is_triage, items = triage.parse(good)
    check("a marked JSON answer is triage", is_triage and len(items) == 1)
    check("an ISO deadline becomes an epoch", items and abs(items[0].expires_at - 1797021000.0) < 1)
    check("a fenced answer is read", triage.parse(f"Here you go:\n```json\n{good}\n```")[0])
    explained = "Nothing on the board, and the weather is ordinary.\n\n" + '{"type": "charm.triage", "items": []}'
    check("an answer that explains itself before the object is still triage", triage.parse(explained) == (True, []))
    check("empty items is triage with nothing to show", triage.parse('{"type":"charm.triage","items":[]}') == (True, []))
    check("prose is not triage", triage.parse("You have two meetings today.") == (False, []))
    check("unmarked JSON is not triage", triage.parse('{"items":[{"title":"x"}]}') == (False, []))
    many = {"type": "charm.triage", "items": [{"title": f"i{i}"} for i in range(9)]}
    check("at most five items", len(triage.parse(json.dumps(many))[1]) == 5)


def wire() -> None:
    try:
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
    except ImportError:
        print("wire: skipped (needs fastapi and httpx)")
        return

    print("wire")
    gate_mod, triage, store = load_package()
    fresh_state(store)
    store.save_config(
        {
            "fake_hermes": True,
            "hermes": {"transcript": "please delete the old builds"},
            "devices": {"sim": {"token": "t0k"}},
            "gate": {"quiet_start": None, "quiet_end": None},
        }
    )

    spec = importlib.util.spec_from_file_location("polyflow_agents_push_plugin_api", PLUGIN / "dashboard" / "plugin_api.py")
    api = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = api
    spec.loader.exec_module(api)
    api.charm_bridge.reset_bridge()

    app = FastAPI()
    app.include_router(api.router, prefix=PREFIX)
    client = TestClient(app)

    def recv_until(ws, kind, limit=40):
        seen = []
        for _ in range(limit):
            message = ws.receive()
            if message.get("bytes") is not None:
                seen.append(("bytes", message["bytes"][0]))
                continue
            frame = json.loads(message["text"])
            seen.append(frame["type"])
            if frame["type"] == kind:
                return frame, seen
        raise AssertionError(f"no {kind} in {seen}")

    with client.websocket_connect(f"{PREFIX}/charm/ws") as ws:
        ws.send_text(json.dumps({"type": "hello", "v": 2, "device_id": "sim", "token": "nope"}))
        refused = json.loads(ws.receive_text())
        check("a bad token is refused", refused["type"] == "error" and "token" in refused["message"])

    with client.websocket_connect(f"{PREFIX}/charm/ws") as ws:
        ws.send_text(json.dumps({"type": "hello", "v": 99, "device_id": "sim", "token": "t0k"}))
        check("a protocol version mismatch is refused", "unsupported" in json.loads(ws.receive_text())["message"])

    with client.websocket_connect(f"{PREFIX}/charm/ws") as ws:
        ws.send_text(json.dumps({"type": "hello", "v": 1, "device_id": "sim", "token": "t0k"}))
        welcome = json.loads(ws.receive_text())
        check("version 1 devices remain supported", welcome["type"] == "welcome" and welcome["v"] == 1)

    # Speech in parts: the first sentence on its own, the rest in runs.
    from polyflow_agents_push_plugin.charm import protocol as proto

    long = "It is 3.5 degrees out. " + "Rain is likely later today. " * 12
    parts = proto.speech_parts(long)
    check("speech is split at sentence ends, the first alone", parts[0] == "It is 3.5 degrees out." and len(parts) > 2)
    check("the parts are the whole text", " ".join(parts) == " ".join(long.split()))
    check("no part is long", all(len(p) <= proto.SAY_PART_CHARS for p in parts))
    check("each part is ready before the last has played: at most twice its length", all(len(b) <= 2 * len(a) for a, b in zip(parts, parts[1:])))
    check("closing quotes stay with their sentence", proto.speech_parts('He said "go." Then he left.') == ['He said "go."', "Then he left."])
    runs = proto.speech_parts(long, streamed=True)
    check("a streamed voice gets long runs: fewer parts, none over the limit, the same text", len(runs) < len(parts) and all(len(p) <= proto.SAY_PART_CHARS for p in runs) and " ".join(runs) == " ".join(long.split()))
    check("one sentence is one part, and nothing is none", proto.speech_parts("Two meetings.") == ["Two meetings."] and proto.speech_parts(" ") == [])

    with client.websocket_connect(f"{PREFIX}/charm/ws") as ws:
        ws.send_text(json.dumps({"type": "hello", "v": 2, "device_id": "sim", "token": "t0k", "say_parts": True}))
        json.loads(ws.receive_text())
        ws.send_text(json.dumps({"type": "voice.set", "voice": "am_fenrir"}))
        first, _ = recv_until(ws, "say.start")
        first_end, _ = recv_until(ws, "say.end")
        second, _ = recv_until(ws, "say.start")
        second_end, _ = recv_until(ws, "say.end")
        check("a device that takes parts gets one clip a sentence", first["part"] == 0 and second["part"] == 1)
        check("and is told which is the last", first_end.get("more") is True and second_end.get("more") is False)
        # A streamed voice: its sound comes as several short clips a sentence.
        ws.send_text(json.dumps({"type": "voice.set", "voice": "orpheus-leo"}))
        starts, ends = [], []
        while not ends or ends[-1].get("more"):
            start, _ = recv_until(ws, "say.start")
            end, _ = recv_until(ws, "say.end")
            starts.append(start)
            ends.append(end)
        check("a streamed voice is sent as it is made: several clips, the sample in one run", len(starts) == 3 and [s["part"] for s in starts] == [0, 1, 2])
        check("as plain sound, and only the last clip says it is the last", all(s["mime"] == "audio/wav" for s in starts) and [e.get("more") for e in ends] == [True, True, False])
        ws.send_text(json.dumps({"type": "voice.set", "voice": ""}))
        recv_until(ws, "voice")

    r = client.post(f"{PREFIX}/charm/proposals", json={"title": "Package arrived", "urgency": "glance", "dedupe_key": "pkg"})
    check("a proposal posted while nobody is connected is queued", r.status_code == 200 and r.json()["card"]["tier"] == "glance")

    with client.websocket_connect(f"{PREFIX}/charm/ws") as ws:
        ws.send_text(json.dumps({"type": "hello", "v": 2, "device_id": "sim", "token": "t0k", "fw": "test"}))
        welcome = json.loads(ws.receive_text())
        check("hello is answered with welcome", welcome["type"] == "welcome" and welcome["v"] == 2)

        # A watch may choose its voice from the ones on offer.
        ids = [v["id"] for v in welcome.get("voices") or []]
        check("welcome lists the voices on offer, none chosen yet", "am_michael" in ids and welcome.get("voice") == "")
        ws.send_text(json.dumps({"type": "voice.set", "voice": "am_michael"}))
        chosen, _ = recv_until(ws, "voice")
        check("choosing a voice is confirmed", chosen["voice"] == "am_michael")
        _, seen = recv_until(ws, "say.end")
        check("and a sample is spoken, outside any turn", "say.start" in seen and ("bytes", 0x03) in seen and "turn" not in seen)
        check("the choice is kept with the device", store.load_config()["devices"]["sim"].get("voice") == "am_michael")
        check("and its token is untouched", store.load_config()["devices"]["sim"].get("token") == "t0k")
        # And its model, from the ones the host offers (§4.3).
        offered = welcome.get("models") or []
        check("welcome lists the models on offer, none chosen yet", [m["name"] for m in offered] == ["small-1", "large-1", "pricey-1"] and welcome.get("model") == "")
        large = offered[1]["id"]
        ws.send_text(json.dumps({"type": "model.set", "model": large}))
        moved, _ = recv_until(ws, "model")
        check("choosing a model is confirmed", moved["model"] == large and "error" not in moved)
        check("the choice is kept with the device", store.load_config()["devices"]["sim"].get("model") == large)
        ws.send_text(json.dumps({"type": "model.set", "model": offered[2]["id"]}))
        kept, _ = recv_until(ws, "model")
        check("a model the host will not switch to is refused with why, and the choice stands", kept["model"] == large and "confirming" in kept.get("error", ""))
        ws.send_text(json.dumps({"type": "model.set", "model": "nobody --provider none"}))
        kept, _ = recv_until(ws, "model")
        check("so is one that was never offered", kept["model"] == large and kept.get("error"))
        ws.send_text(json.dumps({"type": "model.set", "model": ""}))
        back, _ = recv_until(ws, "model")
        check("the host's own model can be chosen again", back["model"] == "" and "model" not in store.load_config()["devices"]["sim"])

        ws.send_text(json.dumps({"type": "voice.set", "voice": "nobody"}))
        refused, _ = recv_until(ws, "error")
        still, _ = recv_until(ws, "voice")
        check("an unknown voice is refused, and the choice stands", refused["code"] == "voice" and still["voice"] == "am_michael")
        ws.send_text(json.dumps({"type": "voice.set", "voice": ""}))
        recv_until(ws, "say.end")
        check("an empty choice goes back to the host's voice", "voice" not in store.load_config()["devices"]["sim"])

        ws.send_text(json.dumps({"type": "state", "raised": True}))
        card, _ = recv_until(ws, "card")
        check("raising the device delivers queued glance cards", card["title"] == "Package arrived")
        check("the device never sees `why`", "why" not in card)
        ws.send_text(json.dumps({"type": "card.action", "id": card["id"], "action": "done"}))

        now = client.post(f"{PREFIX}/charm/proposals", json={"title": "Leave now", "urgency": "now", "dedupe_key": "leave"})
        pushed, _ = recv_until(ws, "card")
        check("a `now` card is pushed immediately", pushed["title"] == "Leave now" and now.json()["delivered"])

        dup = client.post(f"{PREFIX}/charm/proposals", json={"title": "Leave now", "urgency": "now", "dedupe_key": "leave"})
        check("a duplicate is not delivered twice", dup.json()["delivered"] is False)

        # A voice turn the fake answers by halting on an approval.
        ws.send_text(json.dumps({"type": "ptt.start", "sample_rate": 16000}))
        listening, _ = recv_until(ws, "turn")
        check("push-to-talk starts listening", listening["state"] == "listening")
        for _ in range(10):
            ws.send_bytes(bytes([0x01]) + b"\x00\x00" * 1600)
        ws.send_text(json.dumps({"type": "ptt.end"}))
        heard, _ = recv_until(ws, "turn")
        while heard.get("heard") is None:
            heard, _ = recv_until(ws, "turn")
        check("the transcript comes back while thinking", heard["heard"] == "please delete the old builds")
        approval, _ = recv_until(ws, "card")
        check("an approval mid-turn is a card with approve/deny", approval["kind"] == "approval" and approval["actions"] == ["approve", "deny"])
        ws.send_text(json.dumps({"type": "card.action", "id": approval["id"], "action": "approve"}))
        speaking, seen = recv_until(ws, "turn")
        while speaking["state"] != "speaking":
            speaking, more = recv_until(ws, "turn")
            seen += more
        check("approving lets the turn finish", "removed" in speaking["text"])
        check("the approval card is revoked once answered", "card.revoke" in seen)
        start, _ = recv_until(ws, "say.start")
        check("the reply is spoken", start["mime"] == "audio/wav" and start["bytes"] > 1000)
        end, seen = recv_until(ws, "say.end")
        check("speech arrives as tagged binary frames", ("bytes", 0x03) in seen)
        done, _ = recv_until(ws, "turn")
        check("the turn ends", done["state"] == "done")

        # A hook in another process (pre_approval_request in `hermes serve`).
        os.environ.setdefault("HERMES_HOME", str(HOME))
        adapter = importlib.import_module("polyflow_agents_push_plugin.adapter")
        adapter.push.notify = lambda **_: None  # no Expo in a check
        adapter._on_approval_request(command="git push --force", request_id="r-77", session_id="s1", surface="gateway")
        hooked, _ = recv_until(ws, "card", limit=60)
        check("an approval from any session reaches the charm", hooked["kind"] == "approval" and "force" in hooked["body"])
        adapter._on_approval_response(request_id="r-77", choice="once")
        revoked, _ = recv_until(ws, "card.revoke", limit=60)
        check("answered elsewhere → revoked on the charm", revoked["id"] == hooked["id"])

        pushed_texts = []
        adapter.push.notify = lambda **kw: pushed_texts.append(kw)
        triage_out = json.dumps({"type": "charm.triage", "items": [{"title": "Flight delayed", "urgency": "now", "dedupe_key": "fl1"}]})
        adapter._push_cron_delivery("x", f"Cronjob Response: charm sweep\n-----\n\n{triage_out}", flush=0.0)
        swept, _ = recv_until(ws, "card", limit=60)
        check("a cron triage run becomes a charm card", swept["title"] == "Flight delayed")
        check("and is not pushed to the phone as JSON", pushed_texts == [])
        adapter._push_cron_delivery("x", "Cronjob Response: backup\n-----\n\nBackup finished.", flush=0.0)
        check("ordinary cron output still pushes", len(pushed_texts) == 1)

        # A turn that halts on a question (the fake asks when it hears "remind").
        def speaking_text(ws):
            frame, _ = recv_until(ws, "turn", limit=80)
            while frame["state"] != "speaking":
                frame, _ = recv_until(ws, "turn", limit=80)
            recv_until(ws, "say.end", limit=80)
            recv_until(ws, "turn", limit=80)
            return frame["text"]

        ws.send_text(json.dumps({"type": "text", "text": "remind me tomorrow"}))
        question, _ = recv_until(ws, "card", limit=60)
        check("a question mid-turn is a card", question["kind"] == "clarify" and "Remind you" in question["body"])
        ws.send_text(json.dumps({"type": "card.action", "id": question["id"], "action": "dismiss"}))
        check("dismissing a question lets the turn carry on", "No answer" in speaking_text(ws))

        ws.send_text(json.dumps({"type": "text", "text": "remind me later"}))
        question, _ = recv_until(ws, "card", limit=60)
        ws.send_text(json.dumps({"type": "card.action", "id": question["id"], "action": "more", "answer": "water the plants"}))
        check("a typed answer to a question is used", "water the plants" in speaking_text(ws))

        ws.send_text(json.dumps({"type": "text", "text": "remind me tonight"}))
        recv_until(ws, "card", limit=60)

        status = client.get(f"{PREFIX}/charm/status").json()
        check("status lists the device without its token", status["devices"][0]["id"] == "sim" and "t0k" not in json.dumps(status))

    # The device dropped while the agent was halted on that last question.
    # Reconnected, what it says next is still the answer, and the reply that
    # nobody was waiting for any more comes back to it.
    with client.websocket_connect(f"{PREFIX}/charm/ws") as ws:
        ws.send_text(json.dumps({"type": "hello", "v": 2, "device_id": "sim", "token": "t0k", "fw": "test"}))
        recv_until(ws, "welcome")
        ws.send_text(json.dumps({"type": "text", "text": "call mom at six"}))
        frame, _ = recv_until(ws, "turn", limit=80)
        while frame["state"] != "speaking":
            frame, _ = recv_until(ws, "turn", limit=80)
        check("after a reconnect, the next utterance answers the pending question", "call mom at six" in frame["text"])

    api.charm_bridge.reset_bridge()


def questions() -> None:
    """A question nobody answers stops holding the conversation."""
    import asyncio

    print("questions")
    gate_mod, _, _ = load_package()
    bridge_mod = importlib.import_module("polyflow_agents_push_plugin.charm.bridge")
    hermes = importlib.import_module("polyflow_agents_push_plugin.charm.hermes")

    async def scenario():
        fake = hermes.FakeHermes(delay=0)
        bridge = bridge_mod.Bridge(fake, gate_mod.Gate({"quiet_start": None, "quiet_end": None}, localtime=noon), require_token=False)
        loop = asyncio.get_running_loop()
        stale, fresh = loop.create_future(), loop.create_future()
        fake.clarifies.update({"old": stale, "new": fresh})
        bridge._questions["a"] = {"request_id": "old", "card_id": None, "at": time.monotonic() - bridge_mod.QUESTION_TIMEOUT_S - 1}
        bridge._questions["b"] = {"request_id": "new", "card_id": None, "at": time.monotonic()}
        await bridge.housekeeping()
        return stale, fresh, dict(bridge._questions)

    stale, fresh, left = asyncio.run(scenario())
    check("an unanswered question times out with a no-answer reply", stale.done() and stale.result().startswith("(No answer"))
    check("a recent question is left waiting", not fresh.done() and list(left) == ["b"])


def client() -> None:
    """The real `HermesClient` (and the stdlib WebSocket client under it)
    against a stand-in `hermes serve`: same routes, same JSON-RPC framing and
    event shapes as the app's client reads (src/backends/hermes/)."""
    try:
        import asyncio
        import socket
        import threading

        import uvicorn
        from fastapi import FastAPI, Request, WebSocket
    except ImportError:
        print("client: skipped (needs fastapi and uvicorn)")
        return

    print("client")
    # `from __future__ import annotations` makes FastAPI resolve these from
    # module globals; imported inside this function they would read as query params.
    globals().update(Request=Request, WebSocket=WebSocket)
    hermes = importlib.import_module("polyflow_agents_push_plugin.charm.hermes")
    seen: dict = {"rpc": [], "auth": []}
    app = FastAPI()

    @app.post("/api/audio/transcribe")
    async def transcribe(request: Request):
        body = await request.json()
        seen["auth"].append(request.headers.get("authorization"))
        seen["profile"] = request.query_params.get("profile")
        ok = body["mime_type"] == "audio/wav" and body["data_url"].startswith("data:audio/wav;base64,")
        return {"ok": True, "transcript": "  turn on the lights  " if ok else ""}

    @app.post("/api/audio/speak")
    async def speak(request: Request):
        return {"ok": True, "mime_type": "audio/mpeg", "data_url": "data:audio/mpeg;base64,SUQzAAAA"}

    @app.websocket("/api/ws")
    async def ws(socket_: WebSocket):
        if socket_.query_params.get("token") != "secret":
            await socket_.close(4401)
            return
        await socket_.accept()
        approved = asyncio.Event()
        runtime = {"id": "rt-1"}
        while True:
            try:
                frame = json.loads(await socket_.receive_text())
            except Exception:
                return
            seen["rpc"].append(frame["method"])
            method, params, rid = frame["method"], frame.get("params") or {}, frame["id"]

            def event(kind, payload):
                return {"jsonrpc": "2.0", "method": "event", "params": {"type": kind, "session_id": runtime["id"], "payload": payload}}

            if method == "session.resume":
                seen.setdefault("resumed", []).append(params.get("session_id"))
                if params.get("session_id") == "st-1":
                    runtime["id"] = "rt-2"
                    await socket_.send_text(json.dumps({"jsonrpc": "2.0", "id": rid, "result": {"session_id": "rt-2"}}))
                else:
                    await socket_.send_text(json.dumps({"jsonrpc": "2.0", "id": rid, "error": {"message": "session not found"}}))
            elif method == "session.create":
                runtime["id"] = "rt-1"
                await socket_.send_text(json.dumps({"jsonrpc": "2.0", "id": rid, "result": {"session_id": "rt-1", "stored_session_id": "st-1"}}))
            elif method == "approval.respond":
                await socket_.send_text(json.dumps({"jsonrpc": "2.0", "id": rid, "result": {"resolved": 1}}))
                seen["choice"] = params.get("choice")
                approved.set()
            elif method == "prompt.submit":
                seen["prompt"] = params
                await socket_.send_text(json.dumps({"jsonrpc": "2.0", "id": rid, "result": {"status": "queued"}}))
                await socket_.send_text(json.dumps(event("message.start", {})))
                await socket_.send_text(json.dumps(event("approval.request", {"request_id": "ap-1", "command": "lights on"})))

                async def finish():
                    await approved.wait()
                    for chunk in ("Lights ", "are on."):
                        await socket_.send_text(json.dumps(event("message.delta", {"text": chunk})))
                    await socket_.send_text(json.dumps(event("message.complete", {})))

                asyncio.get_running_loop().create_task(finish())
            else:
                await socket_.send_text(json.dumps({"jsonrpc": "2.0", "id": rid, "error": {"message": f"unknown {method}"}}))

    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]

    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.05)

    async def scenario():
        client_ = hermes.HermesClient({"url": f"http://127.0.0.1:{port}", "token": "secret", "profile": "charm"})
        text = await client_.transcribe(hermes.pcm_to_wav(b"\x00\x00" * 1600))
        spoken = await client_.speak("hi")
        events = []

        async def listener(kind, payload):
            events.append((kind, payload))
            if kind == "approval":
                await client_.respond_approval(payload["request_id"], "once", payload.get("session_id"))

        reply = await client_.run_turn("charm:sim", "turn on the lights", [], listener)
        await client_.close()
        first_rpc, first_prompt = list(seen["rpc"]), dict(seen.get("prompt", {}))

        # A restart: a new client given the saved map resumes, not creates.
        remembered = {}
        config = {"url": f"http://127.0.0.1:{port}", "token": "secret"}

        async def approve(kind, payload, c=None):
            if kind == "approval":
                await restarted.respond_approval(payload["request_id"], "once", payload.get("session_id"))

        restarted = hermes.HermesClient(config, sessions={"charm:sim": "st-1"}, remember=remembered.__setitem__)
        seen["rpc"].clear()
        resumed_reply = await restarted.run_turn("charm:sim", "again", [], approve)
        resumed_rpc, resumed_prompt = list(seen["rpc"]), dict(seen.get("prompt", {}))
        await restarted.close()

        # Left behind: closed on the host, and the next turn creates another.
        restarted = hermes.HermesClient(config, sessions={"charm:sim": "st-1"}, remember=remembered.__setitem__)
        await restarted.open_session("charm:sim")
        seen["rpc"].clear()
        await restarted.start_over("charm:sim")
        await restarted.open_session("charm:sim")
        over_rpc = list(seen["rpc"])
        check("starting over closes the old session and creates a new one", over_rpc == ["session.close", "session.create"])
        await restarted.close()

        # A saved session the host no longer has: start a new one, and save it.
        restarted = hermes.HermesClient(config, sessions={"charm:sim": "gone"}, remember=remembered.__setitem__)
        seen["rpc"].clear()
        await restarted.run_turn("charm:sim", "again", [], approve)
        fallback_rpc = list(seen["rpc"])
        await restarted.close()

        return (
            text, spoken, events, reply, client_.stored_session("charm:sim"),
            first_rpc, first_prompt, resumed_reply, resumed_rpc, resumed_prompt, fallback_rpc, remembered,
        )

    (
        text, spoken, events, reply, stored,
        first_rpc, first_prompt, resumed_reply, resumed_rpc, resumed_prompt, fallback_rpc, remembered,
    ) = asyncio.run(scenario())
    server.should_exit = True
    thread.join(5)

    check("transcribe sends a WAV data URL and trims the transcript", text == "turn on the lights")
    check("REST carries the bearer token and the profile", seen["auth"] == ["Bearer secret"] and seen.get("profile") == "charm")
    check("speak decodes the data URL", spoken == ("audio/mpeg", b"ID3\x00\x00\x00"))
    check("a turn creates a session, then submits", first_rpc[:2] == ["session.create", "prompt.submit"])
    check("submit goes to the runtime session id", first_prompt.get("session_id") == "rt-1")
    check("approval events reach the listener with the stored id", events and events[0][0] == "approval" and events[0][1]["session_id"] == "st-1")
    check("the approval answer is sent as a gateway choice", seen.get("choice") == "once")
    check("deltas assemble into the reply", reply == "Lights are on.")
    check("the conversation remembers its stored session", stored == "st-1")
    check("after a restart, a saved session is resumed rather than recreated", resumed_rpc[:2] == ["session.resume", "prompt.submit"] and resumed_reply == "Lights are on.")
    check("the resumed turn runs in the runtime id resume returned", resumed_prompt.get("session_id") == "rt-2")
    check("a saved session the host lost falls back to a new one", fallback_rpc[:3] == ["session.resume", "session.create", "prompt.submit"])
    check("the new session is saved for next time", remembered == {"charm:sim": "st-1"})


def context() -> None:
    """Instructions once per session, and a new session after hours of silence."""
    import asyncio

    from polyflow_agents_push_plugin.charm import bridge as bridge_mod, context as context_mod, gate as gate_mod, hermes, store

    store.context_path().unlink(missing_ok=True)
    now = [1_000_000.0]

    class Host(hermes.FakeHermes):
        def __init__(self):
            super().__init__(delay=0)
            self.session, self.prompts, self.answer = 1, [], '{"short": "Yes.", "full": "Yes."}'

        async def open_session(self, conversation):
            return f"s{self.session}"

        async def start_over(self, conversation):
            self.session += 1

        async def run_turn(self, conversation, text, images, listener):
            self.prompts.append(text)
            return self.answer

    class Transport:
        async def send_text(self, text):
            pass

        async def send_bytes(self, data):
            pass

    host = Host()

    def build():
        return bridge_mod.Bridge(host, gate_mod.Gate({}), require_token=False, context=context_mod.Context(clock=lambda: now[0]))

    async def turn(bridge):
        device = bridge_mod.Device("sim", Transport())
        await bridge._run_turn(device, "hello")
        await device.speech
        return host.prompts[-1].startswith(bridge_mod.RESPONSE_FORMAT)

    async def scenario():
        bridge = build()
        first = await turn(bridge)
        check("a session from before records were kept is left behind", host.session == 2)
        check("the first turn carries the instructions, the next a reminder", first and not await turn(bridge) and host.prompts[-1].startswith(bridge_mod.RESPONSE_REMINDER))
        bridge = build()
        check("a restart does not repeat them", not await turn(bridge) and host.session == 2)
        host.answer = "Just words."
        await turn(bridge)
        host.answer = '{"short": "Yes.", "full": "Yes."}'
        check("a reply in the wrong form gets them again", await turn(bridge) and not await turn(bridge))
        again = [await turn(bridge) for _ in range(context_mod.REPEAT_EVERY)]
        check("and so does every twentieth turn", again.count(True) == 1)
        host.session = 7
        check("a session the host replaced is told afresh", await turn(bridge))
        now[0] += 3 * 3600
        check("three hours on, it is the same session", not await turn(bridge) and host.session == 7)
        now[0] += 5 * 3600
        check("five hours on, a new one, with the instructions", await turn(bridge) and host.session == 8)

    asyncio.run(scenario())
    store.context_path().unlink(missing_ok=True)


def responses() -> None:
    import asyncio

    print("responses")
    gate_mod, _, _ = load_package()
    bridge_mod = importlib.import_module("polyflow_agents_push_plugin.charm.bridge")
    hermes = importlib.import_module("polyflow_agents_push_plugin.charm.hermes")

    class Transport:
        def __init__(self):
            self.frames = []

        async def send_text(self, text):
            self.frames.append(json.loads(text))

        async def send_bytes(self, data):
            pass

    class RecordingHermes(hermes.FakeHermes):
        async def speak(self, text):
            self.spoken = text
            return None

    async def scenario(answer, version=2):
        host = RecordingHermes(delay=0)
        bridge = bridge_mod.Bridge(host, gate_mod.Gate({"quiet_start": None, "quiet_end": None}), require_token=False)
        transport = Transport()
        device = bridge_mod.Device("sim", transport, version)

        async def wait(_listener):
            return answer

        await bridge._await_reply(device, wait)
        await device.speech
        return transport.frames[0], host.spoken

    full = ("Full details. " * 100).strip()
    frame, spoken = asyncio.run(scenario(json.dumps({"short": "Here's the answer.", "full": full})))
    check("short response is displayed and spoken", frame["text"] == spoken == "Here's the answer.")
    check("complete response is sent without the old 600-character limit", frame["full_text"] == full)
    fenced = "```json\n" + json.dumps({"short": "Short.", "full": full}) + "\n```"
    frame, spoken = asyncio.run(scenario(fenced))
    check("fenced model output is accepted", frame["full_text"] == full and spoken == "Short.")
    prose_first = "Here is my answer, written out.\n\n" + json.dumps({"short": "Short.", "full": full})
    frame, spoken = asyncio.run(scenario(prose_first))
    check("an answer written out before the JSON is not shown as the full response",
          frame["full_text"] == full and spoken == "Short.")
    frame, spoken = asyncio.run(scenario('{"short": "Short.", "full": "Line one.\nLine two."}'))
    check("line breaks inside the JSON strings are accepted",
          frame["full_text"] == "Line one.\nLine two." and spoken == "Short.")
    weather = {"kind": "weather", "temp": "39°", "condition": "Sunny spells", "high": "52°", "place": "Atlanta"}
    frame, spoken = asyncio.run(scenario(json.dumps({"short": "Clear and 39.", "full": full, "widget": weather})))
    check("a weather widget is sent, with a condition the watch can draw",
          frame["widget"] == {"kind": "weather", "temp": "39°", "condition": "cloudy", "high": "52°", "place": "Atlanta"})
    unfilled = {**weather, "temp": "<degrees now>°"}
    frame, spoken = asyncio.run(scenario(json.dumps({"short": "Clear.", "full": full, "widget": unfilled})))
    check("a weather widget with no temperature in it is left out", "widget" not in frame)
    check("the reply instructions hold no weather a model could repeat",
          not any(c.isdigit() for c in bridge_mod.RESPONSE_FORMAT.split('"weather"')[1].split("}")[0]))
    frame, spoken = asyncio.run(scenario(json.dumps(
        {"short": "About three hours.", "full": full, "widget": {"kind": "stat", "value": "3h 12m", "label": "to boarding"}})))
    check("a figure widget is sent", frame["widget"] == {"kind": "stat", "value": "3h 12m", "label": "to boarding"})
    frame, spoken = asyncio.run(scenario(json.dumps(
        {"short": "Short.", "full": full, "widget": {"kind": "chart", "value": "1"}})))
    check("a widget the watch cannot draw is left out", "widget" not in frame and spoken == "Short.")
    frame, spoken = asyncio.run(scenario(json.dumps({"short": "long " * 100, "full": full})))
    check("overlong short responses are bounded consistently for display and speech",
          len(spoken) <= 160 and frame["text"] == spoken and spoken.endswith("..."))
    frame, spoken = asyncio.run(scenario(json.dumps({"short": "Short.", "full": full}), version=1))
    check("version 1 devices keep the original caption and speech behavior",
          len(frame["text"]) <= 600 and frame["text"].endswith("...")
          and "full_text" not in frame and spoken == full[:1200])
    frame, spoken = asyncio.run(scenario("The agent returned plain text."))
    check("malformed model output is reported while preserving the answer",
          "couldn't" in spoken and frame["full_text"] == "The agent returned plain text.")


def weather_tool() -> None:
    """The charm profile's own plugin, against canned Open-Meteo replies."""
    print("weather")
    folder = PLUGIN / "charm" / "plugins" / "charm_weather"
    spec = importlib.util.spec_from_file_location("charm_weather", folder / "__init__.py", submodule_search_locations=[str(folder)])
    plugin = importlib.util.module_from_spec(spec)
    sys.modules["charm_weather"] = plugin
    spec.loader.exec_module(plugin)
    tools = {}

    class Context:
        def register_tool(self, **tool):
            tools[tool["name"]] = tool

    plugin.register(Context())
    check("the plugin registers one tool, weather", list(tools) == ["weather"])

    places = [
        {"name": "Portland", "admin1": "Oregon", "country": "United States", "country_code": "US", "latitude": 45.5, "longitude": -122.6},
        {"name": "Portland", "admin1": "Maine", "country": "United States", "country_code": "US", "latitude": 43.6, "longitude": -70.2},
    ]
    hours = [f"2026-12-15T{h:02d}:00" for h in range(24)] + [f"2026-12-16T{h:02d}:00" for h in range(24)]
    asked = []

    def fetch(url, params):
        asked.append((url, params))
        if "geocoding" in url:
            return {"results": places if params["name"] == "Portland" else []}
        return {
            "current": {"time": "2026-12-15T09:15", "temperature_2m": 58.3, "apparent_temperature": 57.5, "weather_code": 51, "wind_speed_10m": 6.6},
            "hourly": {"time": hours, "temperature_2m": [50.0] * 48, "weather_code": [3] * 48, "precipitation_probability": [None] * 48},
            "daily": {"time": ["2026-12-15", "2026-12-16"], "temperature_2m_max": [58.8, 42.2], "temperature_2m_min": [32.3, 31.0],
                      "weather_code": [53, 73], "precipitation_probability_max": [65, 1]},
        }

    run = lambda **args: json.loads(tools["weather"]["handler"](args, fetch=fetch, task_id="t"))
    report = run(place="Portland, ME")
    check("a state picks between places of one name",
          report["place"] == "Portland, Maine, United States" and asked[-1][1]["latitude"] == 43.6)
    check("now is in whole degrees, with a condition the watch can draw",
          report["now"]["temp"] == "58°" and report["now"]["condition"] == "rain" and report["now"]["sky"] == "light drizzle")
    check("today and the days after are told apart",
          report["today"]["high"] == "59°" and [d["date"] for d in report["next_days"]] == ["2026-12-16"])
    check("the hours start from now", report["next_hours"][0].startswith("10:00 50° overcast, rain 0%") and len(report["next_hours"]) == 12)
    before = len(asked)
    run(place="Portland, ME")
    check("asked again soon, it answers from what it has", len(asked) == before)
    check("a place that is not where it was said to be is an error", "error" in run(place="Portland, France"))
    check("no place is an error", "error" in run(place=" , "))

    def down(_url, _params):
        raise OSError("down")

    failed = json.loads(tools["weather"]["handler"]({"place": "Oslo"}, fetch=down))
    check("when the service is down it says not to guess", "do not guess" in failed["error"])


def silence() -> None:
    import asyncio

    print("silence")
    gate_mod, _, _ = load_package()
    bridge_mod = importlib.import_module("polyflow_agents_push_plugin.charm.bridge")
    hermes = importlib.import_module("polyflow_agents_push_plugin.charm.hermes")

    class Transport:
        def __init__(self):
            self.frames = []

        async def send_text(self, text):
            self.frames.append(json.loads(text))

        async def send_bytes(self, data):
            pass

    class DeafHermes(hermes.FakeHermes):
        turns = 0

        async def transcribe(self, wav):
            return ""

        async def run_turn(self, conversation, text, images, listener):
            DeafHermes.turns += 1
            return ""

    async def scenario():
        bridge = bridge_mod.Bridge(DeafHermes(delay=0), gate_mod.Gate({}), require_token=False)
        transport = Transport()
        device = bridge_mod.Device("sim", transport)
        await bridge._voice_turn(device, b"\0" * 32000)
        await device.speech
        return [f for f in transport.frames if f.get("type") == "turn"]

    frames = asyncio.run(scenario())
    check("a recording with no speech in it gets a reply that says so",
          [f.get("text") for f in frames if f.get("state") == "speaking"] == ["Didn't catch that."])
    check("and the turn then ends as any reply does", frames[-1].get("state") == "done")
    check("and asks the agent nothing", DeafHermes.turns == 0)


def moments() -> None:
    import asyncio

    print("moments")
    gate_mod, _, store = load_package()
    bridge_mod = importlib.import_module("polyflow_agents_push_plugin.charm.bridge")
    hermes = importlib.import_module("polyflow_agents_push_plugin.charm.hermes")

    class Transport:
        def __init__(self):
            self.frames = []

        async def send_text(self, text):
            self.frames.append(json.loads(text))

        async def send_bytes(self, data):
            pass

    class BriefingHermes(hermes.FakeHermes):
        prompts = []

        async def run_turn(self, conversation, text, images, listener):
            self.prompts.append((conversation, text))
            return 'Here is the brief.\n{"type": "charm.triage", "items": [{"dedupe_key": "brief:w", "urgency": "digest", ' \
                   '"title": "Today: 52 and clear", "body": "A light jacket will do."}]}'

    async def facts():
        return "## Weather here\nClear, 39F. Today: high 52F."

    async def scenario(hour):
        fresh_state(store)
        host = BriefingHermes(delay=0)
        host.prompts.clear()
        gate = gate_mod.Gate({"quiet_start": None, "quiet_end": None}, localtime=at(hour))
        bridge = bridge_mod.Bridge(host, gate, require_token=False, facts=facts)
        transport = Transport()
        device = bridge_mod.Device("sim", transport)
        bridge.devices["sim"] = device
        await bridge._on_frame(device, "state", {"raised": True})
        if bridge._moment is not None:
            await bridge._moment
        return [f for f in transport.frames if f.get("type") == "card"], host.prompts

    cards, prompts = asyncio.run(scenario(7))
    check("the first raise of the morning asks the agent for a brief",
          len(prompts) == 1 and "first time today" in prompts[0][1] and "high 52F" in prompts[0][1])
    check("the brief does not go into the device's own conversation", prompts and prompts[0][0] != "charm:sim")
    check("its card reaches the raised watch, even when the agent marked it for the digest",
          len(cards) == 1 and cards[0]["title"] == "Today: 52 and clear")
    cards, prompts = asyncio.run(scenario(15))
    check("an ordinary raise asks the agent nothing", not prompts and not cards)


def standing() -> None:
    import asyncio

    print("standing tasks and questions")
    gate_mod, triage, store = load_package()
    bridge_mod = importlib.import_module("polyflow_agents_push_plugin.charm.bridge")
    hermes = importlib.import_module("polyflow_agents_push_plugin.charm.hermes")
    Proposal = gate_mod.Proposal

    class Transport:
        def __init__(self):
            self.frames = []

        async def send_text(self, text):
            self.frames.append(json.loads(text))

        async def send_bytes(self, data):
            pass

    class ScriptedHermes(hermes.FakeHermes):
        def __init__(self, answer):
            super().__init__(delay=0)
            self.answer, self.prompts = answer, []

        async def speak(self, text):
            return None

        async def run_turn(self, conversation, text, images, listener):
            self.prompts.append(text)
            return self.answer

    def setup(answer):
        fresh_state(store)
        store.watches_path().unlink(missing_ok=True)
        host = ScriptedHermes(answer)
        bridge = bridge_mod.Bridge(host, gate_mod.Gate({"quiet_start": None, "quiet_end": None}), require_token=False)
        transport = Transport()
        device = bridge_mod.Device("sim", transport)
        device.state["raised"] = True
        bridge.devices["sim"] = device
        return host, bridge, device, transport

    async def watching():
        host, bridge, device, transport = setup(json.dumps({
            "short": "I'll let you know when it merges.", "full": "Watching pull request 12.",
            "watch": {"what": "polyflowlabs/charm pull request 12 is merged", "days": 2}}))
        await bridge._run_turn(device, "Tell me when PR 12 merges")
        kept = store.load_watches()
        await bridge._run_turn(device, "What are you watching?")
        told = "pull request 12 is merged" in host.prompts[-1]
        card = await bridge.propose(Proposal(title="PR 12 merged", urgency="now", dedupe_key=f"watch:{kept[0]['id']}"))
        after = store.load_watches()
        return kept, told, card, after

    kept, told, card, after = asyncio.run(watching())
    check("a request to be told about something becomes a watch", len(kept) == 1 and "pull request 12" in kept[0]["what"])
    check("the agent is told what it is already watching", told)
    check("the card for a watch ends it", card is not None and kept[0]["id"] not in [w["id"] for w in after])

    async def unwatching():
        host, bridge, device, transport = setup(json.dumps({"short": "Stopped.", "full": "Stopped.", "unwatch": "the charm pull request"}))
        store.add_watch("polyflowlabs/charm pull request 12 is merged")
        store.add_watch("the price of the Fairphone drops below 500")
        await bridge._run_turn(device, "Stop watching that PR")
        return [w["what"] for w in store.load_watches()]

    check("asking to stop ends the watch it names, and only that one",
          asyncio.run(unwatching()) == ["the price of the Fairphone drops below 500"])
    # The voice inbox: reminders, lists and notes kept from a reply.
    def inbox_clean():
        for path in (store.reminders_path(), store.lists_path(), store.notes_path()):
            path.unlink(missing_ok=True)

    async def keeping(reply, said="keep this"):
        host, bridge, device, transport = setup(json.dumps({"short": "Done.", "full": "Done.", **reply}))
        await bridge._run_turn(device, said)
        return host, bridge, device, transport

    inbox_clean()
    asyncio.run(keeping({"remind": {"what": "call the dentist", "in_minutes": 20}}))
    kept = store.load_reminders()
    check("a reminder in so many minutes is kept for that time",
          len(kept) == 1 and kept[0]["what"] == "call the dentist" and 1190 < kept[0]["at"] - time.time() < 1210)
    asyncio.run(keeping({"remind": {"what": "take the bins out", "at": "2031-03-14T09:00"}}))
    at = [r["at"] for r in store.load_reminders() if r["what"] == "take the bins out"]
    check("one for a time of day is kept for that time, as this machine keeps time",
          at == [time.mktime((2031, 3, 14, 9, 0, 0, 0, 0, -1))])
    asyncio.run(keeping({"remind": {"what": "nothing", "at": "soon"}}))
    check("a reminder with no time is not kept", len(store.load_reminders()) == 2)
    host, _, _, _ = asyncio.run(keeping({}, "What reminders do I have?"))
    check("the agent is told the time and the reminders set",
          "It is " in host.prompts[-1] and "call the dentist" in host.prompts[-1] and "take the bins out" in host.prompts[-1])
    asyncio.run(keeping({"unremind": "the dentist"}))
    check("a reminder is cancelled by a few words naming it", [r["what"] for r in store.load_reminders()] == ["take the bins out"])

    async def ringing(dnd=False, quiet=False):
        inbox_clean()
        fresh_state(store)
        settings = {"quiet_start": "00:00", "quiet_end": "23:59"} if quiet else {"quiet_start": None, "quiet_end": None}
        bridge = bridge_mod.Bridge(ScriptedHermes("{}"), gate_mod.Gate(settings), require_token=False)
        transport = Transport()
        device = bridge_mod.Device("sim", transport)
        device.state["dnd"] = dnd
        bridge.devices["sim"] = device
        store.add_reminder("call the dentist", time.time() - 1)
        store.add_reminder("later on", time.time() + 3600)
        await bridge.housekeeping()
        await bridge.housekeeping()
        return [f for f in transport.frames if f.get("type") == "card"], store.load_reminders()

    cards, left = asyncio.run(ringing())
    check("a reminder becomes a card at its time, once, and the others wait",
          len(cards) == 1 and cards[0]["title"] == "Reminder" and cards[0]["body"] == "call the dentist"
          and [r["what"] for r in left] == ["later on"])
    check("it can be done or put off", cards[0]["actions"] == ["done", "snooze"])
    cards, _ = asyncio.run(ringing(quiet=True))
    check("a reminder comes in quiet hours: the person chose the time", len(cards) == 1)
    cards, _ = asyncio.run(ringing(dnd=True))
    check("but not through do not disturb", cards == [])

    inbox_clean()
    asyncio.run(keeping({"list": {"name": "the Shopping list", "add": ["milk", "eggs", "Milk"]}}))
    asyncio.run(keeping({"list": {"name": "shopping", "add": "bread", "remove": ["eggs"]}}))
    check("a list is added to and taken from, under one name however it is said",
          store.load_lists() == {"shopping": ["milk", "bread"]})
    host, _, _, _ = asyncio.run(keeping({}, "What's on the shopping list?"))
    check("the agent is told what the lists hold", "The shopping list: milk, bread." in host.prompts[-1])
    asyncio.run(keeping({"list": {"name": "shopping", "clear": True}}))
    check("a list emptied is gone", store.load_lists() == {})

    asyncio.run(keeping({"note": "the spare key is with Sam"}))
    asyncio.run(keeping({"note": "the wifi password is on the fridge"}))
    host, _, _, _ = asyncio.run(keeping({}, "Where is the spare key?"))
    check("notes are kept and told to the agent, newest first",
          "Notes kept, newest first: the wifi password is on the fridge; the spare key is with Sam." in host.prompts[-1])
    asyncio.run(keeping({"unnote": "the wifi password"}))
    check("a note is dropped by a few words naming it", [n["text"] for n in store.load_notes()] == ["the spare key is with Sam"])
    inbox_clean()

    async def retold():
        host, bridge, device, transport = setup(json.dumps({"short": "Hi.", "full": "Hi."}))
        await bridge._run_turn(device, "one")
        await bridge._run_turn(device, "two")
        reminded = host.prompts[-1].startswith(bridge_mod.RESPONSE_REMINDER)
        old, bridge_mod.RESPONSE_FORMAT = bridge_mod.RESPONSE_FORMAT, bridge_mod.RESPONSE_FORMAT + " And one thing more."
        try:
            await bridge._run_turn(device, "three")
            return reminded, host.prompts[-1].startswith(bridge_mod.RESPONSE_FORMAT)
        finally:
            bridge_mod.RESPONSE_FORMAT = old

    check("instructions that have changed are given in full again to a session told the old ones", asyncio.run(retold()) == (True, True))

    async def looking(camera, images=()):
        host, bridge, device, transport = setup(json.dumps({"short": "Show me the label.", "full": "I need to see it.", "look": True}))
        device.camera = camera
        device.images = list(images)
        await bridge._run_turn(device, "How much sugar is in this?")
        spoke = [f for f in transport.frames if f.get("type") == "turn" and f.get("state") == "speaking"]
        return host.prompts[-1], spoke[-1]

    prompt, spoke = asyncio.run(looking(True))
    check("an agent that asks to look opens the camera of a watch that has one",
          spoke.get("look") is True and spoke["text"] == "Show me the label.")
    check("and is told it may ask, in full or as a reminder like the rest",
          (bridge_mod.LOOK_FORMAT in prompt) == prompt.startswith(bridge_mod.RESPONSE_FORMAT)
          and (bridge_mod.LOOK_REMINDER in prompt) == prompt.startswith(bridge_mod.RESPONSE_REMINDER))
    prompt, spoke = asyncio.run(looking(False))
    check("a watch without a camera is not asked, nor the agent told of one", "look" not in spoke and "camera" not in prompt)
    prompt, spoke = asyncio.run(looking(True, [b"jpeg"]))
    check("a turn that comes with a photo does not invite another",
          bridge_mod.LOOK_FORMAT not in prompt and bridge_mod.LOOK_REMINDER not in prompt)

    fresh_state(store)
    store.watches_path().unlink(missing_ok=True)
    store.add_watch("gone", days=1, now=1000.0)
    check("a watch runs out", store.load_watches() == [])

    asked = '{"type": "charm.triage", "items": [{"kind": "question", "dedupe_key": "q:clash", ' \
            '"title": "Keep the 3pm or the dentist?", "body": "They overlap today.", "actions": ["Keep 3pm", "Dentist"]}, ' \
            '{"kind": "approval", "title": "Not from a model", "actions": ["approve"]}]}'
    _, proposals = triage.parse(asked)
    check("triage may ask a question, with its own answers as buttons",
          proposals[0].kind == "question" and proposals[0].actions == ("Keep 3pm", "Dentist"))
    check("triage cannot mint an approval", proposals[1].kind == "proposal")

    async def answering():
        host, bridge, device, transport = setup(json.dumps({"short": "Moved the dentist to Friday.", "full": "Done."}))
        card = await bridge.propose(proposals[0])
        shown = [f for f in transport.frames if f.get("type") == "card"]
        await bridge._card_action(device, card["id"], "Keep 3pm", {})
        await device.turn
        if device.speech:
            await device.speech
        spoke = [f for f in transport.frames if f.get("type") == "turn" and f.get("state") == "speaking"]
        return shown, host.prompts, spoke, bridge.gate.card(card["id"])

    shown, prompts, spoke, card = asyncio.run(answering())
    check("the watch shows it as a question", shown and shown[0]["kind"] == "clarify" and shown[0]["actions"] == ["Keep 3pm", "Dentist"])
    check("the answer goes back to the agent with the question",
          len(prompts) == 1 and "Keep the 3pm or the dentist?" in prompts[0] and prompts[0].rstrip().endswith("Keep 3pm"))
    check("and what the agent did is shown as a turn", spoke and spoke[0]["text"] == "Moved the dentist to Friday.")
    check("the question is then answered, not pending", card["status"] not in ("queued", "delivered"))


def main() -> int:
    rules()
    wire()
    questions()
    context()
    responses()
    weather_tool()
    silence()
    moments()
    standing()
    client()

    if failures:
        print(f"\n{len(failures)} failed")
        return 1

    print("\nall charm checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
