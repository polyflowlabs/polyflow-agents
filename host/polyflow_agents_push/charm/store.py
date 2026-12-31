"""Where the charm keeps things, and how processes hand work to each other.

Everything is on disk under the *process* Hermes home, for the reason
`devices.py` spells out: the plugin's faces run in different processes. Cron
delivery arrives in the messaging gateway, hooks fire in `hermes serve`, and
the bridge lives in the web server. A proposal from any of them has to reach
the bridge, so it is dropped as a file into `inbox/` and the bridge picks it up.

Layout:

    <home>/polyflow_agents_push/charm/
        config.json     hermes credentials, device tokens, gate settings (0600)
        gate.json       the attention gate's state (see gate.py)
        gate.lock       flock for gate.json
        inbox/          one JSON file per proposal or revocation
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import secrets
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple

try:
    import fcntl
except ImportError:  # Windows: single-process use only.
    fcntl = None  # type: ignore[assignment]

from .. import devices

logger = logging.getLogger(__name__)


def root() -> Path:
    override = os.environ.get("POLYFLOW_CHARM_HOME", "").strip()

    if override:
        return Path(override)

    return devices._hermes_home() / devices.STORE_DIRNAME / "charm"


def ensure_root() -> Path:
    path = root()
    (path / "inbox").mkdir(parents=True, exist_ok=True)

    return path


def write_json_atomic(path: Path, data: Any, *, mode: int = 0o644) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))

    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, indent=2, sort_keys=True)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except Exception:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def read_json(path: Path, default: Any) -> Any:
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except FileNotFoundError:
        return default
    except (OSError, ValueError):
        logger.warning("[charm] unreadable %s; starting from empty", path, exc_info=True)

        return default


@contextlib.contextmanager
def locked(name: str) -> Iterator[None]:
    """An exclusive lock across processes. Held only for a read-modify-write."""
    path = ensure_root() / f"{name}.lock"

    with open(path, "a+") as handle:
        if fcntl is not None:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            if fcntl is not None:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


# ── The voice inbox ──────────────────────────────────────────────────────────
#
# What the person says to keep: reminders ("remind me at nine to call the
# dentist"), lists ("add milk to the shopping list") and notes ("note that
# the spare key is with Sam"). The bridge records them from a turn's reply
# and tells the agent what is kept with each later turn, so they can be read
# back. A reminder becomes a card when its time comes (bridge.housekeeping).

REMINDER_MAX = 40
LIST_MAX = 12
LIST_ITEMS_MAX = 60
NOTE_MAX = 200


def reminders_path() -> Path:
    return ensure_root() / "reminders.json"


def lists_path() -> Path:
    return ensure_root() / "lists.json"


def notes_path() -> Path:
    return ensure_root() / "notes.json"


def load_reminders() -> List[Dict[str, Any]]:
    """The reminders waiting for their time, soonest first."""
    data = read_json(reminders_path(), [])
    kept = [r for r in data if isinstance(r, dict) and r.get("what") and isinstance(r.get("at"), (int, float))]

    return sorted(kept, key=lambda r: float(r["at"]))


def add_reminder(what: str, at: float, now: Optional[float] = None) -> Optional[Dict[str, Any]]:
    """Keep a reminder for the time `at` (epoch seconds). None if it says nothing."""
    now = time.time() if now is None else now
    what = " ".join(str(what or "").split())[:200]

    if not what:
        return None

    with locked("reminders"):
        reminder = {"id": secrets.token_hex(3), "what": what, "at": float(at), "created": now}
        # The furthest off make way: the next ones are the ones that matter.
        kept = sorted(load_reminders() + [reminder], key=lambda r: float(r["at"]))[:REMINDER_MAX]
        write_json_atomic(reminders_path(), kept)

    return reminder


def take_due_reminders(now: Optional[float] = None) -> List[Dict[str, Any]]:
    """The reminders whose time has come, which are no longer kept."""
    now = time.time() if now is None else now

    with locked("reminders"):
        reminders = load_reminders()
        due = [r for r in reminders if float(r["at"]) <= now]

        if due:
            write_json_atomic(reminders_path(), [r for r in reminders if float(r["at"]) > now])

    return due


def remove_reminders(matching: str) -> List[Dict[str, Any]]:
    """Drop every reminder that shares a word of substance with `matching`."""
    words = _words(matching)

    with locked("reminders"):
        reminders = load_reminders()
        removed = [r for r in reminders if words & _words(r["what"])]

        if removed:
            write_json_atomic(reminders_path(), [r for r in reminders if r not in removed])

    return removed


def _words(text: Any) -> set:
    """The words of a phrase that say what it is about."""
    plain = "".join(c if c.isalnum() else " " for c in str(text or "").lower())

    return {w for w in plain.split() if len(w) > 2 and w not in ("the", "that", "this", "about", "reminder", "remind", "list", "note")}


def _list_name(name: Any) -> str:
    name = " ".join(str(name or "").lower().split())

    # "the shopping list" and "shopping" are one list.
    for lead in ("my ", "the "):
        if name.startswith(lead):
            name = name[len(lead):]
    if name.endswith(" list"):
        name = name[: -len(" list")]

    return name[:40]


def load_lists() -> Dict[str, List[str]]:
    data = read_json(lists_path(), {})

    return {str(k): [str(i) for i in v] for k, v in data.items() if isinstance(v, list)} if isinstance(data, dict) else {}


def change_list(name: Any, add: Any = None, remove: Any = None, clear: bool = False) -> Optional[Tuple[str, List[str]]]:
    """Add to a list and take from it, making it if it is new. A list left
    empty is gone. Returns its name and what it now holds, or None if it has
    no name or there are too many lists to start another."""
    name = _list_name(name)

    if not name:
        return None

    def items(raw: Any) -> List[str]:
        raw = [raw] if isinstance(raw, str) else raw if isinstance(raw, list) else []

        return [" ".join(str(i).split())[:80] for i in raw if str(i).strip()]

    with locked("lists"):
        lists = load_lists()

        if name not in lists and len(lists) >= LIST_MAX:
            return None

        held = [] if clear else lists.get(name, [])
        gone = {i.lower() for i in items(remove)}
        held = [i for i in held if i.lower() not in gone]

        for item in items(add):
            if item.lower() not in {i.lower() for i in held}:
                held.append(item)

        held = held[-LIST_ITEMS_MAX:]

        if held:
            lists[name] = held
        else:
            lists.pop(name, None)

        write_json_atomic(lists_path(), lists)

    return name, held


def load_notes() -> List[Dict[str, Any]]:
    data = read_json(notes_path(), [])

    return [n for n in data if isinstance(n, dict) and n.get("text")] if isinstance(data, list) else []


def add_note(text: Any, now: Optional[float] = None) -> Optional[Dict[str, Any]]:
    now = time.time() if now is None else now
    text = " ".join(str(text or "").split())[:500]

    if not text:
        return None

    with locked("notes"):
        note = {"id": secrets.token_hex(3), "text": text, "at": now}
        write_json_atomic(notes_path(), (load_notes() + [note])[-NOTE_MAX:])

    return note


def remove_notes(matching: str) -> List[Dict[str, Any]]:
    """Drop every note that shares a word of substance with `matching`."""
    words = _words(matching)

    with locked("notes"):
        notes = load_notes()
        removed = [n for n in notes if words & _words(n["text"])]

        if removed:
            write_json_atomic(notes_path(), [n for n in notes if n not in removed])

    return removed


# ── Watches ──────────────────────────────────────────────────────────────────
#
# Things the person asked to be told about ("tell me when the PR merges").
# The bridge records them from a turn; every sweep reads them (charm-sweep.sh),
# checks each, and proposes a card keyed `watch:<id>` when it has happened,
# which is also what ends the watch.

WATCH_MAX = 12
WATCH_DEFAULT_DAYS = 7


def watches_path() -> Path:
    return ensure_root() / "watches.json"


def load_watches(now: Optional[float] = None) -> List[Dict[str, Any]]:
    """The watches still running. Expired ones are not returned."""
    now = time.time() if now is None else now
    data = read_json(watches_path(), [])

    return [w for w in data if isinstance(w, dict) and float(w.get("until") or 0) > now] if isinstance(data, list) else []


def add_watch(what: str, days: Any = None, now: Optional[float] = None) -> Optional[Dict[str, Any]]:
    now = time.time() if now is None else now
    what = " ".join(str(what or "").split())[:300]

    if not what:
        return None

    try:
        days = min(max(float(days), 1.0 / 24), 90.0)
    except (TypeError, ValueError):
        days = WATCH_DEFAULT_DAYS

    with locked("watches"):
        watches = load_watches(now)
        watch = {"id": secrets.token_hex(3), "what": what, "created": now, "until": now + days * 86400}
        watches = (watches + [watch])[-WATCH_MAX:]
        write_json_atomic(watches_path(), watches)

    return watch


def remove_watch(watch_id: str = "", *, matching: str = "") -> List[Dict[str, Any]]:
    """End a watch by id, or every watch whose description shares a word with `matching`."""
    words = {w for w in matching.lower().split() if len(w) > 3}

    def hit(watch: Dict[str, Any]) -> bool:
        if watch_id:
            return watch.get("id") == watch_id

        return bool(words & set(str(watch.get("what", "")).lower().split()))

    with locked("watches"):
        watches = load_watches()
        removed = [w for w in watches if hit(w)]

        if removed:
            write_json_atomic(watches_path(), [w for w in watches if not hit(w)])

    return removed


# ── Config ───────────────────────────────────────────────────────────────────


def config_path() -> Path:
    return root() / "config.json"


def load_config() -> Dict[str, Any]:
    data = read_json(config_path(), {})

    return data if isinstance(data, dict) else {}


def save_config(config: Dict[str, Any]) -> None:
    # Holds a Hermes credential and device tokens: owner-only.
    write_json_atomic(config_path(), config, mode=0o600)


def pair_device(device_id: str, label: str = "") -> str:
    """Mint (or rotate) the token a device presents in its `hello`."""
    token = secrets.token_urlsafe(24)

    with locked("config"):
        config = load_config()
        config.setdefault("devices", {})[device_id] = {"token": token, "label": label, "pairedAt": int(time.time())}
        save_config(config)

    return token


# ── Inbox ────────────────────────────────────────────────────────────────────


def drop(item: Dict[str, Any]) -> Optional[Path]:
    """Hand a proposal or revocation to the bridge, from any process.

    Never raises: callers are hooks and delivery paths that must not fail
    because the charm is not set up.
    """
    try:
        inbox = ensure_root() / "inbox"
        name = f"{time.time_ns():020d}-{secrets.token_hex(4)}.json"
        tmp = inbox / f".{name}"

        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(item, handle)
        os.replace(tmp, inbox / name)

        return inbox / name
    except Exception:
        logger.warning("[charm] could not drop into the inbox", exc_info=True)

        return None


def take_all() -> List[Dict[str, Any]]:
    """Everything waiting, oldest first, removed as it is read."""
    inbox = root() / "inbox"

    try:
        names = sorted(p for p in os.listdir(inbox) if p.endswith(".json") and not p.startswith("."))
    except FileNotFoundError:
        return []

    items: List[Dict[str, Any]] = []

    for name in names:
        path = inbox / name

        try:
            with open(path, encoding="utf-8") as handle:
                item = json.load(handle)
            if isinstance(item, dict):
                items.append(item)
        except (OSError, ValueError):
            logger.warning("[charm] dropping unreadable inbox item %s", name)
        finally:
            with contextlib.suppress(OSError):
                os.unlink(path)

    return items


# ── Sessions ─────────────────────────────────────────────────────────────────


def sessions_path() -> Path:
    return root() / "sessions.json"


def load_sessions() -> Dict[str, str]:
    """Conversation name → the Hermes session it continues.

    Kept on disk so a restart of `hermes serve` resumes each device's
    conversation instead of starting it over with no history.
    """
    data = read_json(sessions_path(), {})

    return {str(k): str(v) for k, v in data.items()} if isinstance(data, dict) else {}


def save_session(conversation: str, session_id: str) -> None:
    with locked("sessions"):
        data = load_sessions()
        data[conversation] = session_id
        write_json_atomic(sessions_path(), data, mode=0o600)


def context_path() -> Path:
    return root() / "context.json"


def load_context() -> Dict[str, Dict[str, Any]]:
    """Conversation name → what context.py keeps about it."""
    data = read_json(context_path(), {})

    return {str(k): v for k, v in data.items() if isinstance(v, dict)} if isinstance(data, dict) else {}


def save_context(conversation: str, kept: Dict[str, Any]) -> None:
    with locked("context"):
        data = load_context()
        data[conversation] = kept
        write_json_atomic(context_path(), data, mode=0o600)
