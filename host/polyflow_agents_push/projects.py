"""Projects, on disk.

A project is a name and one ongoing conversation: the app opens onto the
current project's conversation instead of an empty page, and every device that
talks to this host sees the same list. That second half is why they live here
and not on the phone.

Kept beside the device registry and written the same way, for the same reason:
the file is small and changes rarely, so a whole-file atomic replace is easier
to reason about than partial updates.

A project only *names* a Hermes session. Nothing here creates, reads or deletes
one: removing a project leaves its conversation where it was, reachable from
the app's History.
"""

from __future__ import annotations

import json
import logging
import os
import re
import secrets
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, List

from . import devices

logger = logging.getLogger(__name__)

STORE_FILENAME = "projects.json"

# Every profile has this one. It is what the app opens onto before anyone has
# made a project, so it is created on first use, keeps its name, and cannot be
# removed: an app with no project to select has nowhere to land.
GENERAL_ID = "general"
GENERAL_NAME = "General"

MAX_PER_PROFILE = 50
MAX_NAME_LENGTH = 60
# A stored Hermes session id is short (`20260818_195944_3b37eb`); the ceiling
# only stops the file being used to hold something else.
MAX_SESSION_ID_LENGTH = 200

# The same rule as `devices._PROFILE_LABEL_RE`, which mirrors Hermes's own: the
# label is the `?profile=` the app already sends on every request.
_PROFILE_LABEL_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")

# One process serves the routes, on a thread pool; the lock covers each
# read-modify-write so two phones renaming at once cannot lose one of them.
_LOCK = threading.Lock()
_UNSET: Any = object()


class ProjectError(ValueError):
    """A request this store refuses. `status` is the HTTP answer for it."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def store_path() -> Path:
    """Beside `devices.json`: machine-level, whichever profile a request names."""
    return devices.store_path().parent / STORE_FILENAME


def normalize_profile(value: Any) -> str:
    """The profile a request is about; `""` is the default profile.

    Hermes addresses its default profile by leaving the parameter out, and
    also answers to the name `default`. Both are folded to `""` so one profile
    cannot end up with two lists.
    """
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ProjectError("profile must be a string")

    label = value.strip()

    if label in ("", "default"):
        return ""
    if not _PROFILE_LABEL_RE.match(label):
        raise ProjectError("profile is not a valid profile name")

    return label


def clean_name(value: Any) -> str:
    """A project name as it is stored: no control characters, trimmed, 1 to 60 long."""
    if not isinstance(value, str):
        raise ProjectError("name must be a string")

    name = _CONTROL_RE.sub("", value).strip()

    if not name:
        raise ProjectError("name is required")
    if len(name) > MAX_NAME_LENGTH:
        raise ProjectError(f"name must be at most {MAX_NAME_LENGTH} characters")

    return name


def clean_session_id(value: Any) -> str | None:
    """The stored session id a project points at, or `None` for none yet."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ProjectError("sessionId must be a string or null")

    session_id = value.strip()

    if not session_id:
        return None
    if len(session_id) > MAX_SESSION_ID_LENGTH or _CONTROL_RE.search(session_id):
        raise ProjectError("sessionId is not a session id")

    return session_id


def _load() -> List[Dict[str, Any]]:
    try:
        with store_path().open(encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return []
    except Exception:
        logger.warning("[polyflow_agents_push] project store unreadable; treating as empty", exc_info=True)

        return []

    rows = data.get("projects") if isinstance(data, dict) else None

    return [row for row in rows or [] if isinstance(row, dict) and row.get("id")]


def _save(rows: List[Dict[str, Any]]) -> None:
    path = store_path()
    path.parent.mkdir(parents=True, exist_ok=True)

    # Same directory, so the replace is atomic on the same filesystem.
    handle = tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, prefix=".projects-", suffix=".tmp", delete=False
    )
    try:
        with handle:
            json.dump({"version": 1, "projects": rows}, handle, indent=2)
        # Before the replace, so the file is never readable by anyone else
        # under its real name.
        os.chmod(handle.name, 0o600)
        os.replace(handle.name, path)
    except Exception:
        Path(handle.name).unlink(missing_ok=True)
        raise


def _of(rows: List[Dict[str, Any]], profile: str) -> List[Dict[str, Any]]:
    return [row for row in rows if str(row.get("profile") or "") == profile]


def _ensure_general(rows: List[Dict[str, Any]], profile: str) -> bool:
    """Add the profile's General project if it is missing. True when it was."""
    if any(row.get("id") == GENERAL_ID for row in _of(rows, profile)):
        return False

    now = int(time.time())
    rows.append(
        {
            "id": GENERAL_ID,
            "name": GENERAL_NAME,
            "profile": profile,
            "sessionId": None,
            "createdAt": now,
            "updatedAt": now,
        }
    )

    return True


def _public(row: Dict[str, Any]) -> Dict[str, Any]:
    session_id = row.get("sessionId")

    return {
        "id": str(row.get("id") or ""),
        # General's name is fixed here rather than trusted from the file, so a
        # hand-edit cannot leave the app's default project under another name.
        "name": GENERAL_NAME if row.get("id") == GENERAL_ID else str(row.get("name") or ""),
        "profile": str(row.get("profile") or ""),
        "sessionId": session_id if isinstance(session_id, str) and session_id else None,
        "createdAt": int(row.get("createdAt") or 0),
        "updatedAt": int(row.get("updatedAt") or 0),
    }


def _ordered(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """General first, then most recently changed."""
    return sorted(
        rows,
        key=lambda row: (
            0 if row.get("id") == GENERAL_ID else 1,
            -int(row.get("updatedAt") or 0),
            -int(row.get("createdAt") or 0),
            str(row.get("id") or ""),
        ),
    )


def list_projects(profile: str = "") -> List[Dict[str, Any]]:
    """One profile's projects. Creates General the first time it is asked."""
    with _LOCK:
        rows = _load()

        if _ensure_general(rows, profile):
            _save(rows)

        return [_public(row) for row in _ordered(_of(rows, profile))]


def create(profile: str, name: Any) -> Dict[str, Any]:
    cleaned = clean_name(name)

    with _LOCK:
        rows = _load()
        _ensure_general(rows, profile)

        if len(_of(rows, profile)) >= MAX_PER_PROFILE:
            raise ProjectError(f"this agent already has {MAX_PER_PROFILE} projects; delete one first", status=409)

        taken = {row.get("id") for row in _of(rows, profile)}
        project_id = f"p-{secrets.token_hex(4)}"

        while project_id in taken:
            project_id = f"p-{secrets.token_hex(4)}"

        now = int(time.time())
        row = {
            "id": project_id,
            "name": cleaned,
            "profile": profile,
            "sessionId": None,
            "createdAt": now,
            "updatedAt": now,
        }
        rows.append(row)
        _save(rows)

        return _public(row)


def update(profile: str, project_id: str, *, name: Any = _UNSET, session_id: Any = _UNSET) -> Dict[str, Any] | None:
    """Rename a project, or point it at a session (or at none). `None` when there is no such project."""
    cleaned_name = _UNSET if name is _UNSET else clean_name(name)
    cleaned_session = _UNSET if session_id is _UNSET else clean_session_id(session_id)

    if cleaned_name is not _UNSET and project_id == GENERAL_ID:
        raise ProjectError("the General project cannot be renamed", status=403)

    with _LOCK:
        rows = _load()
        # So General can be given its conversation before anything has listed.
        added = _ensure_general(rows, profile)
        row = next((candidate for candidate in _of(rows, profile) if candidate.get("id") == project_id), None)

        if row is None:
            if added:
                _save(rows)

            return None

        changed = False

        if cleaned_name is not _UNSET and row.get("name") != cleaned_name:
            row["name"] = cleaned_name
            changed = True

        if cleaned_session is not _UNSET and (row.get("sessionId") or None) != cleaned_session:
            row["sessionId"] = cleaned_session
            changed = True

        if changed:
            row["updatedAt"] = int(time.time())

        if changed or added:
            _save(rows)

        return _public(row)


def delete(profile: str, project_id: str) -> bool:
    """Forget a project. Its session is not touched. False when there is no such project."""
    if project_id == GENERAL_ID:
        raise ProjectError("the General project cannot be deleted", status=403)

    with _LOCK:
        rows = _load()
        remaining = [
            row for row in rows if not (str(row.get("profile") or "") == profile and row.get("id") == project_id)
        ]

        if len(remaining) == len(rows):
            return False

        _save(remaining)

        return True
