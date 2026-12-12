"""Reading the triage skill's output (docs/charm.md §5.1).

The `charm-triage` skill answers with a JSON object marked
`"type": "charm.triage"`. Anything that is not exactly that is **not triage**
and yields no proposals: a model that rambles must not become a banner, and
an unrelated cron job whose output happens to be JSON must not be swallowed.

The marker is what lets the cron delivery path tell a triage run from any other
job without a second config: the platform sees only text.
"""

from __future__ import annotations

import datetime as _dt
import json
from typing import Any, Dict, List, Optional, Tuple

from .gate import Proposal

MARKER = "charm.triage"
MAX_ITEMS = 5

def _parse_time(value: Any) -> Optional[float]:
    if value in (None, ""):
        return None

    if isinstance(value, (int, float)):
        return float(value)

    try:
        parsed = _dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None

    if parsed.tzinfo is None:
        parsed = parsed.astimezone()

    return parsed.timestamp()


def _extract(text: str) -> Optional[Dict[str, Any]]:
    """The marked triage object in a cron run's output, wherever it sits.

    The skill asks for the object alone, but models also explain themselves
    first or fence it. What they wrote around it is dropped: the marker is what
    makes it triage, and prose from a triage run must not become a banner.
    """
    decoder = json.JSONDecoder(strict=False)
    found = None
    start = text.find("{")

    while start != -1:
        try:
            data, _ = decoder.raw_decode(text, start)
        except ValueError:
            data = None

        if isinstance(data, dict) and data.get("type") == MARKER:
            found = data

        start = text.find("{", start + 1)

    return found


def parse(text: str, *, source: str = "triage") -> Tuple[bool, List[Proposal]]:
    """`(is_triage, proposals)`. Invalid items are skipped, not guessed at."""
    data = _extract(str(text or ""))

    if data is None:
        return False, []

    items = data.get("items")

    if not isinstance(items, list):
        return True, []

    proposals: List[Proposal] = []

    for item in items[:MAX_ITEMS]:
        if not isinstance(item, dict) or not str(item.get("title") or "").strip():
            continue

        actions = item.get("actions")

        proposals.append(
            Proposal(
                title=str(item["title"]),
                body=str(item.get("body") or ""),
                urgency=str(item.get("urgency") or "glance"),
                dedupe_key=str(item.get("dedupe_key") or ""),
                actions=tuple(str(a) for a in actions) if isinstance(actions, list) else ("done", "snooze"),
                expires_at=_parse_time(item.get("expires_at")),
                source=str(item.get("source") or source),
                # The only kind a model may choose. Approvals and clarifies
                # come from a halted turn, never from triage.
                kind="question" if item.get("kind") == "question" else "proposal",
                why=str(item.get("why") or "")[:500],
            )
        )

    return True, proposals
