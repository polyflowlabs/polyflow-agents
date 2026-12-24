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
from typing import Any, Dict, Iterator, List, Optional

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
