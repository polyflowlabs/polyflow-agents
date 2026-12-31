"""How much of itself a watch's conversation carries (docs/charm.md §4.4).

Everything sent in a Hermes session is sent again with every later turn. So
the instructions on how to reply are given in full once and then only
referred to, and a conversation left alone for hours is not picked up again:
the next turn starts a new session.

Kept per conversation, on disk, so a restart of `hermes serve` neither
repeats the instructions nor forgets how long ago the last turn was.
"""

from __future__ import annotations

import time
from typing import Any, Callable, Dict

from . import store

# This long without a turn, and the next one starts a new session.
FRESH_AFTER_HOURS = 4.0
# The instructions are given again after this many turns: Hermes compresses a
# long session, and a summary of them is not them.
REPEAT_EVERY = 20


class Context:
    def __init__(self, fresh_after_hours: float = FRESH_AFTER_HOURS, *, clock: Callable[[], float] = time.time) -> None:
        # 0 never starts afresh.
        self.fresh_after = fresh_after_hours * 3600
        self._clock = clock
        self._kept: Dict[str, Dict[str, Any]] = store.load_context()

    def stale(self, conversation: str) -> bool:
        """Whether to leave the old session behind. One with no record is from
        before records were kept, and carries the instructions many times."""
        if self.fresh_after <= 0:
            return False

        kept = self._kept.get(conversation)

        return kept is None or self._clock() - float(kept.get("at") or 0) > self.fresh_after

    def instructed(self, conversation: str, session: str, form: str = "") -> bool:
        """Whether this session has been told how to reply, recently enough,
        and in these words: `form` names the instructions as they are now, so
        a session told an older set is told again."""
        kept = self._kept.get(conversation) or {}

        return (
            kept.get("session") == session
            and 0 < int(kept.get("turns") or 0) < REPEAT_EVERY
            and str(kept.get("form") or "") == form
        )

    def replied(self, conversation: str, session: str, *, instructed: bool, form: str = "") -> None:
        """A turn ended. `instructed`: it carried the instructions in full."""
        was = self._kept.get(conversation) or {}
        turns = 1 if instructed else int(was.get("turns") or 0) + 1
        form = form if instructed else str(was.get("form") or "")
        self._keep(conversation, {"session": session, "at": self._clock(), "turns": turns, "form": form})

    def misread(self, conversation: str) -> None:
        """The reply was not in the form asked for: say it in full next time."""
        kept = self._kept.get(conversation)

        if kept:
            self._keep(conversation, {**kept, "turns": 0})

    def _keep(self, conversation: str, kept: Dict[str, Any]) -> None:
        self._kept[conversation] = kept
        store.save_context(conversation, kept)


def from_config(config: Dict[str, Any]) -> Context:
    try:
        return Context(float(config.get("fresh_after_hours", FRESH_AFTER_HOURS)))
    except (TypeError, ValueError):
        return Context()
