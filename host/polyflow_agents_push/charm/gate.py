"""The attention gate (docs/charm.md §5.3).

The model proposes; this decides. Deterministic, persisted, and boring on
purpose: an interruption you did not want should be traceable to a rule here,
not to a prompt.

Every proposal from any source passes through `submit()`:

1. **Dedupe** on `dedupe_key` within a window. Three sweeps proposing the same
   thing is one card.
2. **Expiry.** A proposal already past `expires_at` is dropped; a queued card
   that passes it is expired and revoked from the device.
3. **Tier** by urgency: `now` interrupts, `glance` waits for the next raise,
   `digest` waits for the next digest time.
4. **Budget.** At most `budget_per_hour` `now` interruptions that are not
   approvals. Over budget is demoted to `glance`, never dropped.
5. **Quiet hours and DND** demote `now` to `glance`, except approvals when
   `approvals_break_quiet` is set — a turn is halted on those.
6. **Feedback.** Shown / acted / dismissed counts per source, which the bridge
   can hand back to the triage profile.

State is one JSON file guarded by a flock (`store.py`), because proposals
arrive from more than one process.
"""

from __future__ import annotations

import dataclasses
import hashlib
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

from . import protocol, store

APPROVAL_KINDS = ("approval", "clarify")
# The `source` of a card that is a reminder the person set (store.py).
REMINDER_SOURCE = "reminder"

DEFAULTS: Dict[str, Any] = {
    "budget_per_hour": 2,
    "dedupe_window_s": 6 * 3600,
    "quiet_start": "22:00",
    "quiet_end": "07:00",
    "approvals_break_quiet": True,
    "digest_times": ["08:00", "18:00"],
    "snooze_s": 30 * 60,
    "max_queued": 20,
    # Cards that are delivered but never acted on stop being interesting.
    "retain_s": 24 * 3600,
    # Moments (docs/charm.md §5.2): a raise that is worth a triage of its own.
    "moments": True,
    "moment_day_start": "05:00",  # the first raise from here until noon is the morning brief
    "moment_idle_s": 3 * 3600,  # a raise after this long away is a catch-up
    "moment_gap_s": 3600,  # and no two moments closer than this
}


@dataclasses.dataclass
class Proposal:
    title: str
    body: str = ""
    urgency: str = "glance"
    dedupe_key: str = ""
    actions: Tuple[str, ...] = ("done",)
    expires_at: Optional[float] = None
    source: str = "agent"
    kind: str = "proposal"  # proposal | approval | clarify | question
    ref: Dict[str, Any] = dataclasses.field(default_factory=dict)
    why: str = ""

    def __post_init__(self) -> None:
        self.title = protocol.clamp_text(self.title, 60)
        self.body = protocol.clamp_text(self.body, 220)
        self.urgency = self.urgency if self.urgency in protocol.URGENCIES else "glance"

        if self.kind == "question":
            # The agent is asking: its buttons are the answers, in its own words.
            answers = [protocol.clamp_text(a, protocol.ANSWER_MAX) for a in self.actions if str(a).strip()]
            self.actions = tuple(a for a in answers if a)[:2] or ("more",)
        else:
            self.actions = tuple(a for a in self.actions if a in protocol.CARD_ACTIONS)[:2] or ("done",)

        if not self.dedupe_key:
            digest = hashlib.sha1(f"{self.source}|{self.title}|{self.body}".encode()).hexdigest()[:16]
            self.dedupe_key = f"auto:{digest}"

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "Proposal":
        fields = {f.name for f in dataclasses.fields(cls)}
        clean = {k: v for k, v in data.items() if k in fields}

        if "actions" in clean:
            clean["actions"] = tuple(clean["actions"] or ())
        if clean.get("expires_at") is not None:
            clean["expires_at"] = float(clean["expires_at"])

        return cls(**clean)

    def to_dict(self) -> Dict[str, Any]:
        data = dataclasses.asdict(self)
        data["actions"] = list(self.actions)

        return data


@dataclasses.dataclass
class Decision:
    tier: str  # now | glance | digest | drop
    reason: str
    card: Optional[Dict[str, Any]] = None


def _minutes(hhmm: str) -> int:
    hours, _, minutes = hhmm.partition(":")

    return int(hours) * 60 + int(minutes or 0)


class Gate:
    """One gate per host. All methods take `now` so tests can drive the clock."""

    def __init__(
        self,
        settings: Optional[Dict[str, Any]] = None,
        *,
        localtime: Callable[[float], time.struct_time] = time.localtime,
    ) -> None:
        self.settings = {**DEFAULTS, **(settings or {})}
        self._localtime = localtime

    # ── State ────────────────────────────────────────────────────────────

    def _path(self):
        return store.ensure_root() / "gate.json"

    def _load(self) -> Dict[str, Any]:
        state = store.read_json(self._path(), {})

        if not isinstance(state, dict):
            state = {}

        state.setdefault("cards", {})
        state.setdefault("seen", {})
        state.setdefault("interrupts", [])
        state.setdefault("feedback", {})
        state.setdefault("last_digest", 0.0)
        state.setdefault("seq", 0)

        return state

    def _save(self, state: Dict[str, Any]) -> None:
        store.write_json_atomic(self._path(), state)

    def _mutate(self, fn: Callable[[Dict[str, Any]], Any]) -> Any:
        with store.locked("gate"):
            state = self._load()
            result = fn(state)
            self._save(state)

            return result

    # ── Moments ──────────────────────────────────────────────────────────

    def moment(self, now: Optional[float] = None) -> Optional[str]:
        """The device was just raised. Which moment that is, if any.

        `morning` is the first raise of the day, between the day's start and
        noon. `return` is a raise after a long time away, outside quiet hours.
        Anything else is an ordinary glance and returns None. The raise is
        recorded either way, so the next one knows how long it has been.
        """
        now = time.time() if now is None else now
        local = self._localtime(now)
        minute = local.tm_hour * 60 + local.tm_min
        day = f"{local.tm_year}-{local.tm_yday}"
        settings = self.settings

        def decide(state: Dict[str, Any]) -> Optional[str]:
            last_raise = float(state.get("last_raise") or 0.0)
            state["last_raise"] = now

            if not settings.get("moments"):
                return None

            if _minutes(settings["moment_day_start"]) <= minute < 12 * 60 and state.get("last_morning") != day:
                state["last_morning"] = day
                state["last_moment"] = now

                return "morning"

            away = now - last_raise if last_raise else 0.0
            since_moment = now - float(state.get("last_moment") or 0.0)

            if (
                away >= float(settings["moment_idle_s"])
                and since_moment >= float(settings["moment_gap_s"])
                and not self.in_quiet_hours(now)
            ):
                state["last_moment"] = now

                return "return"

            return None

        return self._mutate(decide)

    # ── Rules ────────────────────────────────────────────────────────────

    def in_quiet_hours(self, now: float) -> bool:
        start, end = self.settings.get("quiet_start"), self.settings.get("quiet_end")

        if not start or not end:
            return False

        local = self._localtime(now)
        minute = local.tm_hour * 60 + local.tm_min
        lo, hi = _minutes(start), _minutes(end)

        return lo <= minute < hi if lo <= hi else (minute >= lo or minute < hi)

    def _decide(self, state: Dict[str, Any], p: Proposal, now: float, dnd: bool) -> Decision:
        if p.expires_at is not None and p.expires_at <= now:
            return Decision("drop", "already expired")

        seen_at = state["seen"].get(p.dedupe_key)

        if seen_at is not None and now - float(seen_at) < float(self.settings["dedupe_window_s"]):
            return Decision("drop", "duplicate")

        urgent_kind = p.kind in APPROVAL_KINDS
        # A reminder comes at the time the person chose: it is not the agent
        # deciding to interrupt, so it is outside the budget and quiet hours.
        # Do not disturb, set on the device, still holds it.
        asked = p.source == REMINDER_SOURCE
        tier = "now" if urgent_kind or asked else p.urgency

        if tier == "now" and asked:
            return Decision("glance", "do not disturb") if dnd else Decision("now", "ok")

        if tier == "now":
            quiet = dnd or self.in_quiet_hours(now)

            if quiet and not (urgent_kind and self.settings["approvals_break_quiet"]):
                return Decision("glance", "quiet hours" if not dnd else "do not disturb")

            if not urgent_kind:
                hour_ago = now - 3600
                recent = [t for t in state["interrupts"] if t > hour_ago]

                if len(recent) >= int(self.settings["budget_per_hour"]):
                    return Decision("glance", "interrupt budget spent")

        return Decision(tier, "ok")

    # ── API ──────────────────────────────────────────────────────────────

    def submit(self, proposal: Proposal, now: Optional[float] = None, *, dnd: bool = False) -> Decision:
        now = time.time() if now is None else now

        def apply(state: Dict[str, Any]) -> Decision:
            self._prune(state, now)
            decision = self._decide(state, proposal, now, dnd)

            if decision.tier == "drop":
                return decision

            state["seq"] += 1
            card = {
                **proposal.to_dict(),
                "id": f"c{state['seq']}",
                "tier": decision.tier,
                "status": "queued",
                "created_at": now,
                "decided_because": decision.reason,
            }

            state["cards"][card["id"]] = card
            state["seen"][proposal.dedupe_key] = now

            if decision.tier == "now" and proposal.kind not in APPROVAL_KINDS and proposal.source != REMINDER_SOURCE:
                state["interrupts"].append(now)

            self._cap_queue(state)
            decision.card = card

            return decision

        return self._mutate(apply)

    def card(self, card_id: str) -> Optional[Dict[str, Any]]:
        """A card by id, as stored, or None."""
        with store.locked("gate"):
            return self._load()["cards"].get(card_id)

    def pending(self, tiers: Tuple[str, ...], now: Optional[float] = None) -> List[Dict[str, Any]]:
        """Cards not yet acted on, in the given tiers, most urgent then oldest first.

        Includes cards already delivered: a device that reconnects gets its
        screen back.
        """
        now = time.time() if now is None else now

        def apply(state: Dict[str, Any]) -> List[Dict[str, Any]]:
            self._prune(state, now)
            self._release_snoozed(state, now)
            live = [
                c
                for c in state["cards"].values()
                if c["tier"] in tiers and c["status"] in ("queued", "delivered", "seen")
            ]

            return sorted(live, key=lambda c: (0 if c["tier"] == "now" else 1, c["created_at"]))

        return self._mutate(apply)

    def mark(self, card_id: str, event: str, now: Optional[float] = None) -> Optional[Dict[str, Any]]:
        """Record what happened to a card. Returns it, or None if unknown.

        Events: delivered, seen, acted, dismissed, snoozed, revoked.
        """
        now = time.time() if now is None else now

        def apply(state: Dict[str, Any]) -> Optional[Dict[str, Any]]:
            card = state["cards"].get(card_id)

            if card is None:
                return None

            stats = state["feedback"].setdefault(card.get("source") or "agent", {"seen": 0, "acted": 0, "dismissed": 0, "snoozed": 0})

            if event == "delivered" and card["status"] == "queued":
                card["status"] = "delivered"
            elif event == "seen" and card["status"] in ("queued", "delivered"):
                card["status"] = "seen"
                stats["seen"] += 1
            elif event in ("acted", "dismissed", "revoked"):
                card["status"] = event
                card["closed_at"] = now
                if event != "revoked":
                    stats[event] += 1
            elif event == "snoozed":
                card["status"] = "snoozed"
                card["tier"] = "glance"
                card["snooze_until"] = now + float(self.settings["snooze_s"])
                stats["snoozed"] += 1

            return dict(card)

        return self._mutate(apply)

    def revoke_key(self, dedupe_key: str, now: Optional[float] = None) -> List[str]:
        """Close every open card with this key; returns their ids for the device."""
        now = time.time() if now is None else now

        def apply(state: Dict[str, Any]) -> List[str]:
            closed = []

            for card in state["cards"].values():
                if card.get("dedupe_key") == dedupe_key and card["status"] in ("queued", "delivered", "seen", "snoozed"):
                    card["status"] = "revoked"
                    card["closed_at"] = now
                    closed.append(card["id"])

            return closed

        return self._mutate(apply)

    def expire(self, now: Optional[float] = None) -> List[str]:
        """Expire cards past their deadline; returns ids to revoke on devices."""
        now = time.time() if now is None else now

        def apply(state: Dict[str, Any]) -> List[str]:
            gone = []

            for card in state["cards"].values():
                exp = card.get("expires_at")

                if exp is not None and exp <= now and card["status"] in ("queued", "delivered", "seen", "snoozed"):
                    card["status"] = "expired"
                    card["closed_at"] = now
                    gone.append(card["id"])

            return gone

        return self._mutate(apply)

    def release_digest(self, now: Optional[float] = None) -> List[Dict[str, Any]]:
        """At a digest time, move held digest cards to the glance queue."""
        now = time.time() if now is None else now
        times = [_minutes(t) for t in self.settings.get("digest_times") or []]

        def apply(state: Dict[str, Any]) -> List[Dict[str, Any]]:
            last = float(state["last_digest"])
            local = self._localtime(now)
            minute = local.tm_hour * 60 + local.tm_min
            # The most recent digest slot at or before now, today.
            due = [t for t in times if t <= minute]

            if not due:
                return []

            slot_epoch = now - (minute - max(due)) * 60 - local.tm_sec

            if last >= slot_epoch:
                return []

            state["last_digest"] = now
            released = []

            for card in state["cards"].values():
                if card["tier"] == "digest" and card["status"] == "queued":
                    card["tier"] = "glance"
                    released.append(dict(card))

            return released

        return self._mutate(apply)

    def feedback(self) -> Dict[str, Any]:
        return self._load()["feedback"]

    def summary(self, now: Optional[float] = None) -> Dict[str, Any]:
        now = time.time() if now is None else now
        state = self._load()
        open_cards = [c for c in state["cards"].values() if c["status"] in ("queued", "delivered", "seen", "snoozed")]

        return {
            "open": {tier: sum(1 for c in open_cards if c["tier"] == tier) for tier in protocol.URGENCIES},
            "interrupts_last_hour": sum(1 for t in state["interrupts"] if t > now - 3600),
            "quiet_now": self.in_quiet_hours(now),
            "feedback": state["feedback"],
            "settings": self.settings,
        }

    # ── Housekeeping ─────────────────────────────────────────────────────

    def _prune(self, state: Dict[str, Any], now: float) -> None:
        window = float(self.settings["dedupe_window_s"])
        retain = float(self.settings["retain_s"])
        state["seen"] = {k: v for k, v in state["seen"].items() if now - float(v) < window}
        state["interrupts"] = [t for t in state["interrupts"] if t > now - 3600]
        state["cards"] = {
            cid: c
            for cid, c in state["cards"].items()
            if c["status"] in ("queued", "delivered", "seen", "snoozed") or now - float(c.get("closed_at", now)) < retain
        }

    def _release_snoozed(self, state: Dict[str, Any], now: float) -> None:
        for card in state["cards"].values():
            if card["status"] == "snoozed" and float(card.get("snooze_until", 0)) <= now:
                card["status"] = "queued"

    def _cap_queue(self, state: Dict[str, Any]) -> None:
        """Bound the open glance/digest queue; the oldest proposals go first."""
        cap = int(self.settings["max_queued"])
        open_cards = sorted(
            (c for c in state["cards"].values() if c["status"] == "queued" and c["tier"] in ("glance", "digest")),
            key=lambda c: c["created_at"],
        )

        for card in open_cards[: max(0, len(open_cards) - cap)]:
            card["status"] = "dismissed"
            card["closed_at"] = card["created_at"]
            card["decided_because"] = "queue full"
