"""Apps: small pages the agent builds and the phone runs (`docs/artifacts.md` §8).

An app is a handful of files — HTML, CSS, JavaScript, a few pictures — with an
entry page, a name, and a list of outside addresses it would like to reach.
The agent hands them over through its tools (`tools.py`), content and all, and
the phone downloads them and runs them in a web view it treats as hostile.

    ~/.hermes/polyflow_agents_push/artifacts/
      artifacts.db            the app's row, its kept versions, and its data
      files/<id>.json         the manifest, as the artifact's own bytes
      files/<id>.v<n>.json    the manifest version n had
      apps/<id>/<sha256>      each file any kept version names, once

**An app is an artifact.** Its manifest is filed in the artifact store under
kind `app`, so it is listed, versioned, pushed about and deleted like every
other artifact, and nothing about the phone's list had to learn a second
source. The store keeps the manifests a rewrite replaced; the files they name
are kept here by content, so ten versions of an app that changed one line cost
one extra file.

**An app belongs to one profile.** The agent that built it is the only one an
app may ask (`docs/artifacts.md` §8.4), so the profile is written on the row
when the app is made and every read is checked against it. A request that
names another profile finds nothing.

**Nothing an agent sends is trusted to be well-formed.** Paths, file types,
sizes and the outside addresses are all checked here, and checked again on the
phone: this module is one wall and not the last.

Stdlib only, like the rest of the plugin.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import logging
import re
import secrets
import shutil
import sqlite3
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

from . import artifacts

logger = logging.getLogger(__name__)

APPS_DIRNAME = "apps"
APP_MIME = "application/vnd.polyflow.app+json"

# What an app may be made of. Small on purpose: these are pages for a phone
# screen, written into a tool call by a model, and every limit here is also a
# limit on what a confused or steered model can leave on the disk.
MAX_FILES = 64
MAX_FILE_BYTES = 512 * 1024
MAX_APP_BYTES = 2 * 1024 * 1024
MAX_PATH_LENGTH = 100
MAX_PATH_DEPTH = 6
MAX_NAME_LENGTH = 60
MAX_DESCRIPTION_LENGTH = 300
MAX_DOMAINS = 10
MAX_DOMAIN_LENGTH = 253

# What an app may keep (`/apps/{id}/data`). Values are JSON.
MAX_DATA_KEYS = 200
MAX_DATA_VALUE_BYTES = 64 * 1024
MAX_DATA_APP_BYTES = 1024 * 1024
MAX_DATA_KEY_LENGTH = 128

DEFAULT_ENTRY = "index.html"

# Extension → the type the file is served as. The list is the allow-list: a
# file with any other extension is refused. Text types are sent by the agent
# as text; the rest as base64 (`BINARY_EXTENSIONS`).
FILE_TYPES: Dict[str, str] = {
    "html": "text/html",
    "css": "text/css",
    "js": "text/javascript",
    "mjs": "text/javascript",
    "json": "application/json",
    "svg": "image/svg+xml",
    "txt": "text/plain",
    "md": "text/markdown",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "woff2": "font/woff2",
    "wasm": "application/wasm",
}
BINARY_EXTENSIONS = frozenset({"png", "jpg", "jpeg", "gif", "webp", "woff2", "wasm"})

# The phone puts its UI runtime beside every app under these two names
# (`docs/artifacts.md` §8.7). They are the phone's files: an app that could
# bring its own `polyflow-ui.js` would have a page that links the runtime
# running something else. Lower case, and compared so; the first part of a
# path is what is checked, since a folder of that name would sit where the
# file goes. The phone refuses them again (`src/apps/ui.ts`).
RESERVED_NAMES = frozenset({"polyflow-ui.js", "polyflow-ui.css"})

_SEGMENT = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9._-]*$")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
# A real top-level name: letters, or a punycode one. This is what refuses
# every spelling of an IPv4 address (`127.0.0.1`, `2130706433`, `0x7f.1`),
# since each ends in a label of digits or hex.
_TLD = re.compile(r"^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$")
# Not starting with a dot or a dash: a key is the last piece of a URL, and
# "." and ".." are pieces a client folds away before the request is made.
_DATA_KEY = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._:-]{0,%d}$" % (MAX_DATA_KEY_LENGTH - 1))
_APP_ID = re.compile(r"^[0-9a-f]{24}$")
_SHA = re.compile(r"^[0-9a-f]{64}$")

# Names that mean this machine, this network, or nowhere public. An app that
# could name the host could talk to the agent's own API with no credential the
# phone ever gave it; one that could name the home network could reach the
# router. A tailnet name is on the list because that is how the phone usually
# reaches the host.
_PRIVATE_SUFFIXES = (
    "localhost", "local", "localdomain", "internal", "intranet", "lan", "home", "corp", "private",
    "arpa", "test", "invalid", "example", "onion", "ts.net", "tailscale.net",
)


class AppError(ValueError):
    """Something an agent or the phone sent that this store refuses. `status` is the HTTP answer."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


# ── Paths on disk ────────────────────────────────────────────────────────────


def apps_dir() -> Path:
    return artifacts.store_dir() / APPS_DIRNAME


def _blob_dir(app_id: str) -> Path:
    return apps_dir() / app_id


def _blob_path(app_id: str, sha: str) -> Path:
    return _blob_dir(app_id) / sha


# ── What is allowed ──────────────────────────────────────────────────────────


def normalize_profile(value: Any) -> str:
    """The profile an app belongs to; `""` is the default one. The same folding `projects.py` does."""
    if value is None:
        return ""
    if not isinstance(value, str):
        raise AppError("profile must be a string")

    label = value.strip()

    if label in ("", "default"):
        return ""
    if not re.match(r"^[a-z0-9][a-z0-9_-]{0,63}$", label):
        raise AppError("profile is not a valid profile name")

    return label


def _public_profile(profile: str) -> str:
    return profile or "default"


def extension_of(path: str) -> str:
    name = path.rsplit("/", 1)[-1]

    return name.rsplit(".", 1)[-1].lower() if "." in name else ""


def clean_path(value: Any) -> str:
    """One file's place inside the app, or an `AppError` saying what is wrong with it.

    Relative, forward slashes, plain segments, a known extension. Refused
    rather than repaired: a path that needed repairing is a path the page's
    own links would not match afterwards.
    """
    if not isinstance(value, str) or not value:
        raise AppError("a file path must be a non-empty string")
    if len(value) > MAX_PATH_LENGTH:
        raise AppError(f"{value[:40]!r}…: a file path is at most {MAX_PATH_LENGTH} characters")
    if _CONTROL.search(value) or "\\" in value:
        raise AppError(f"{value!r}: a file path cannot hold control characters or backslashes")
    if value.startswith("/") or re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", value):
        raise AppError(f"{value!r}: a file path is relative to the app, like css/style.css")

    segments = value.split("/")

    if len(segments) > MAX_PATH_DEPTH:
        raise AppError(f"{value!r}: at most {MAX_PATH_DEPTH} folders deep")

    for segment in segments:
        if segment in ("", ".", ".."):
            raise AppError(f"{value!r}: a file path cannot hold empty, . or .. parts")
        if not _SEGMENT.match(segment):
            raise AppError(f"{value!r}: use letters, digits, dot, dash and underscore in file names")

    if segments[0].lower() in RESERVED_NAMES:
        raise AppError(
            f"{value!r}: that name is kept for the phone's own UI files, which are already beside every app. "
            "Leave it out of `files` and link it from the page; call app_ui_reference to see how"
        )

    if extension_of(value) not in FILE_TYPES:
        raise AppError(f"{value!r}: the file type is not allowed. Allowed: {', '.join(sorted(FILE_TYPES))}")

    return value


def clean_domain(value: Any) -> str:
    """One outside address an app may ask for: a hostname, or `*.` and a hostname.

    A name and nothing else — no scheme, port, path or address. Lowercased.
    Refused: anything that is or could be this machine or the network it is
    on (see `_PRIVATE_SUFFIXES`), and every form of IP address.
    """
    if not isinstance(value, str):
        raise AppError("a domain must be a string")

    domain = value.strip().lower()
    hint = "give a hostname only, like api.example.com or *.example.com"

    if not domain or len(domain) > MAX_DOMAIN_LENGTH:
        raise AppError(f"{value[:60]!r} is not a domain: {hint}")

    host = domain[2:] if domain.startswith("*.") else domain
    labels = host.split(".")

    if len(labels) < 2 or not all(_LABEL.match(label) for label in labels):
        raise AppError(f"{value[:60]!r} is not a domain: {hint}")
    if not _TLD.match(labels[-1]):
        raise AppError(f"{value[:60]!r} is not allowed: an app cannot name an IP address")
    if any(host == suffix or host.endswith("." + suffix) for suffix in _PRIVATE_SUFFIXES):
        raise AppError(f"{value[:60]!r} is not allowed: an app cannot reach this machine or the local network")
    return domain


def clean_domains(value: Any) -> List[str]:
    """The domains an app asks for: cleaned, without repeats, in the order given."""
    if value is None:
        return []
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, (list, tuple)):
        raise AppError("domains must be a list of hostnames")

    seen: List[str] = []

    for item in value:
        domain = clean_domain(item)

        if domain not in seen:
            seen.append(domain)

    if len(seen) > MAX_DOMAINS:
        raise AppError(f"an app may ask for at most {MAX_DOMAINS} domains")

    return seen


def _clean_text(value: Any, what: str, limit: int, *, required: bool) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise AppError(f"{what} must be a string")

    text = re.sub(r"\s+", " ", _CONTROL.sub(" ", value)).strip()

    if required and not text:
        raise AppError(f"{what} is required")
    if len(text) > limit:
        raise AppError(f"{what} must be at most {limit} characters")

    return text


def decode_file(path: str, content: Any) -> bytes:
    """The bytes of one file as the agent sent it: text as text, anything binary as base64."""
    if not isinstance(content, str):
        raise AppError(f"{path}: the content must be a string")

    if extension_of(path) in BINARY_EXTENSIONS:
        try:
            data = base64.b64decode("".join(content.split()), validate=True)
        except (binascii.Error, ValueError):
            raise AppError(f"{path}: a binary file must be sent as base64")
    else:
        data = content.encode("utf-8")

    if not data:
        raise AppError(f"{path}: the file is empty")
    if len(data) > MAX_FILE_BYTES:
        raise AppError(f"{path}: {len(data)} bytes is over the {MAX_FILE_BYTES} byte limit for one file")

    return data


def _files_argument(value: Any) -> Dict[str, Any]:
    """`files` as a mapping, however the model spelled it.

    The schema says an object of path → content. Small models also send the
    object as a JSON string, or a list of `{path, content}`; both are read,
    since refusing them teaches the model nothing it can act on.
    """
    if value is None:
        return {}

    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            raise AppError("files must be an object of path → content")

    if isinstance(value, list):
        mapping: Dict[str, Any] = {}

        for item in value:
            if not isinstance(item, dict) or not isinstance(item.get("path"), str):
                raise AppError("files must be an object of path → content")

            mapping[item["path"]] = item.get("content")

        return mapping

    if not isinstance(value, dict):
        raise AppError("files must be an object of path → content")

    return value


def _check_layout(entries: Iterable[Dict[str, Any]]) -> None:
    """The rules about the set of files as a whole: how many, how large, and no two that collide."""
    rows = list(entries)

    if not rows:
        raise AppError("an app needs at least one file")
    if len(rows) > MAX_FILES:
        raise AppError(f"an app may hold at most {MAX_FILES} files")

    total = sum(int(row["size"]) for row in rows)

    if total > MAX_APP_BYTES:
        raise AppError(f"{total} bytes is over the {MAX_APP_BYTES} byte limit for one app")

    # A phone's disk does not tell `App.js` from `app.js`, and cannot hold a
    # file and a folder of one name.
    lowered = [row["path"].lower() for row in rows]

    if len(set(lowered)) != len(lowered):
        raise AppError("two files differ only by upper and lower case")

    for path in lowered:
        if any(other.startswith(path + "/") for other in lowered):
            raise AppError(f"{path!r} is both a file and a folder")


def _clean_entry(value: Any, paths: Iterable[str]) -> str:
    entry = clean_path(value or DEFAULT_ENTRY)

    if extension_of(entry) != "html":
        raise AppError("entry must be an .html file")
    if entry not in set(paths):
        raise AppError(f"entry {entry!r} is not one of the app's files")

    return entry


# ── The manifest ─────────────────────────────────────────────────────────────


def _stored_manifest(row: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """What the artifact's bytes say. None when they are gone or are not a manifest."""
    try:
        body = json.loads(artifacts.file_path(row).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None

    if not isinstance(body, dict) or not isinstance(body.get("files"), list):
        return None

    return body


def _public_manifest(row: Dict[str, Any], body: Dict[str, Any], *, app_id: str) -> Dict[str, Any]:
    """The manifest as the phone and the agent see it.

    The version and the times are the row's, not the stored bytes': the
    bytes are what is hashed to tell whether anything changed, so they hold
    only what the agent chose.
    """
    return {
        "id": app_id,
        "name": str(body.get("name") or ""),
        "description": str(body.get("description") or ""),
        "entry": str(body.get("entry") or DEFAULT_ENTRY),
        "files": [
            {"path": str(item["path"]), "size": int(item["size"]), "sha256": str(item["sha256"])}
            for item in body.get("files", [])
            if isinstance(item, dict) and item.get("path") and _SHA.match(str(item.get("sha256") or ""))
        ],
        "domains": [str(domain) for domain in body.get("domains", []) if isinstance(domain, str)],
        "version": int(row.get("version") or 1),
        "profile": _public_profile(str(row.get("profile") or "")),
        "createdAt": int(row["created_at"]),
        "updatedAt": int(row["updated_at"]),
    }


def _app_row(app_id: str, profile: str) -> Optional[Dict[str, Any]]:
    """The artifact row of an app this profile owns, or None.

    Unknown, not an app, and another profile's app are one answer on purpose:
    a profile is not told what the other one has built.
    """
    if not isinstance(app_id, str) or not _APP_ID.match(app_id):
        return None

    row = artifacts.get(app_id)

    if row is None or row.get("kind") != "app" or str(row.get("profile") or "") != profile:
        return None

    return row


def _row_or_raise(app_id: str, profile: str) -> Dict[str, Any]:
    row = _app_row(app_id, profile)

    if row is None:
        raise AppError("no such app", status=404)

    return row


def manifest(app_id: str, profile: str, version: Optional[int] = None) -> Dict[str, Any]:
    """One app's manifest — the current one, or a kept earlier version's."""
    row = _row_or_raise(app_id, profile)

    if version is not None and int(version) != int(row.get("version") or 1):
        kept = artifacts.get_version(app_id, int(version))

        if kept is None:
            raise AppError("that version of the app was not kept", status=404)

        row = {**kept, "profile": row.get("profile")}

    body = _stored_manifest(row)

    if body is None:
        raise AppError("the app's manifest is missing", status=410)

    return _public_manifest(row, body, app_id=app_id)


def list_apps(profile: str) -> List[Dict[str, Any]]:
    """Every app this profile has, newest first, without the file lists."""
    found: List[Dict[str, Any]] = []
    offset = 0

    while True:
        rows, total = artifacts.list_rows(kind="app", limit=200, offset=offset, profile=profile)

        for row in rows:
            body = _stored_manifest(row)

            if body is None:
                continue

            full = _public_manifest(row, body, app_id=str(row["id"]))
            found.append({key: full[key] for key in ("id", "name", "description", "version", "domains", "updatedAt")})

        offset += len(rows)

        if not rows or offset >= total:
            return found


def _file_entries(app_id: str, files: Dict[str, bytes]) -> List[Dict[str, Any]]:
    """Write each file under its hash and describe it. Sorted, so the same files are the same manifest."""
    folder = _blob_dir(app_id)
    folder.mkdir(parents=True, exist_ok=True)
    entries: List[Dict[str, Any]] = []

    for path in sorted(files):
        data = files[path]
        sha = hashlib.sha256(data).hexdigest()
        target = folder / sha

        if not target.is_file():
            artifacts._write_bytes(target, data)

        entries.append({"path": path, "size": len(data), "sha256": sha})

    return entries


def _record(
    *,
    app_id: str,
    profile: str,
    body: Dict[str, Any],
    session_id: Optional[str],
    tool: str,
    title: Optional[str],
) -> Dict[str, Any]:
    """File the manifest as the artifact's bytes, then let go of files no kept version names."""
    data = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    artifacts.record(
        data=data,
        name=f"{artifacts.safe_name(body['name'])}.app.json",
        session_id=session_id,
        origin="agent",
        tool=tool,
        source_path=None,
        mime_type=APP_MIME,
        title=title,
        artifact_id=app_id,
        kind="app",
        profile=profile,
    )
    _collect_blobs(app_id)

    return manifest(app_id, profile)


def _collect_blobs(app_id: str) -> None:
    """Remove the files no kept manifest names. Never raises: a leftover file is not worth failing an update for."""
    try:
        row = artifacts.get(app_id)

        if row is None:
            return

        wanted = set()
        rows = [row]

        for kept in artifacts.list_versions(app_id) or []:
            archived = artifacts.get_version(app_id, int(kept["version"]))

            if archived is not None:
                rows.append(archived)

        for each in rows:
            body = _stored_manifest(each)

            if body is None:
                # A manifest that cannot be read names nothing we can check,
                # so nothing is removed on its account.
                return

            wanted.update(str(item.get("sha256")) for item in body["files"] if isinstance(item, dict))

        for path in _blob_dir(app_id).iterdir():
            if path.is_file() and _SHA.match(path.name) and path.name not in wanted:
                path.unlink(missing_ok=True)
    except Exception:
        logger.warning("[polyflow_agents_push] could not tidy the files of app %s", app_id, exc_info=True)


def create(
    *,
    profile: str,
    name: Any,
    description: Any = "",
    files: Any = None,
    entry: Any = None,
    domains: Any = None,
    session_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Make an app. Returns its manifest. Raises `AppError` for anything refused; nothing is kept then."""
    clean_name = _clean_text(name, "name", MAX_NAME_LENGTH, required=True)
    clean_description = _clean_text(description, "description", MAX_DESCRIPTION_LENGTH, required=False)
    clean_list = clean_domains(domains)
    decoded: Dict[str, bytes] = {}

    for raw_path, content in _files_argument(files).items():
        path = clean_path(raw_path)
        decoded[path] = decode_file(path, content)

    _check_layout({"path": path, "size": len(data)} for path, data in decoded.items())
    clean_entry = _clean_entry(entry, decoded)

    app_id = secrets.token_hex(12)

    try:
        body = {
            "id": app_id,
            "name": clean_name,
            "description": clean_description,
            "entry": clean_entry,
            "files": _file_entries(app_id, decoded),
            "domains": clean_list,
            "profile": _public_profile(profile),
        }

        return _record(app_id=app_id, profile=profile, body=body, session_id=session_id, tool="app_create", title=clean_name)
    except Exception:
        if artifacts.get(app_id) is None:
            shutil.rmtree(_blob_dir(app_id), ignore_errors=True)

        raise


def update(
    *,
    profile: str,
    app_id: Any,
    files: Any = None,
    name: Any = None,
    description: Any = None,
    domains: Any = None,
    entry: Any = None,
) -> Dict[str, Any]:
    """Change an app: a new version when anything differs, the same one when nothing does.

    `files` holds only what changes — a path with content is written, a path
    with null is removed, and every file not named stays as it was.
    """
    row = _row_or_raise(str(app_id or ""), profile)
    app_id = str(row["id"])
    current = _stored_manifest(row)

    if current is None:
        raise AppError("the app's manifest is missing", status=410)

    entries: Dict[str, Dict[str, Any]] = {
        str(item["path"]): {"path": str(item["path"]), "size": int(item["size"]), "sha256": str(item["sha256"])}
        for item in current["files"]
        if isinstance(item, dict)
    }
    written: Dict[str, bytes] = {}

    for raw_path, content in _files_argument(files).items():
        path = clean_path(raw_path)

        if content is None:
            if path not in entries:
                raise AppError(f"{path}: there is no such file to remove")

            del entries[path]
        else:
            written[path] = decode_file(path, content)
            entries[path] = {"path": path, "size": len(written[path]), "sha256": ""}

    _check_layout(entries.values())

    body = {
        "id": app_id,
        "name": _clean_text(name, "name", MAX_NAME_LENGTH, required=True) if name is not None else str(current.get("name") or ""),
        "description": _clean_text(description, "description", MAX_DESCRIPTION_LENGTH, required=False)
        if description is not None
        else str(current.get("description") or ""),
        "entry": _clean_entry(entry if entry is not None else current.get("entry"), entries),
        "domains": clean_domains(domains) if domains is not None else [d for d in current.get("domains", []) if isinstance(d, str)],
        "profile": _public_profile(profile),
    }

    for item in _file_entries(app_id, written):
        entries[item["path"]] = item

    body["files"] = [entries[path] for path in sorted(entries)]

    # The title follows the name only when the agent renamed the app: a title
    # the person typed on the phone otherwise stays (`artifacts.record`).
    return _record(app_id=app_id, profile=profile, body=body, session_id=None, tool="app_update", title=body["name"] if name is not None else None)


def file_entry(app_id: str, profile: str, path: str, version: Optional[int] = None) -> Tuple[Path, Dict[str, Any], str]:
    """Where one file's bytes are, its manifest entry, and the type to serve it as."""
    found = manifest(app_id, profile, version)

    for item in found["files"]:
        if item["path"] == path:
            target = _blob_path(app_id, item["sha256"])

            if not target.is_file():
                raise AppError("the file's bytes are missing", status=410)

            return target, item, FILE_TYPES.get(extension_of(path), "application/octet-stream")

    raise AppError("no such file in this app", status=404)


def read_file(app_id: str, profile: str, path: str) -> Tuple[bytes, Dict[str, Any]]:
    target, item, _mime = file_entry(app_id, profile, path)

    return target.read_bytes(), item


def delete(app_id: str) -> bool:
    """The app, every kept version, its files and its data. False when there was no such artifact."""
    removed = artifacts.delete(app_id)

    if _APP_ID.match(app_id or ""):
        shutil.rmtree(_blob_dir(app_id), ignore_errors=True)

        conn = _connect()

        try:
            with conn:
                conn.execute("DELETE FROM app_data WHERE app_id = ?", (app_id,))
        finally:
            conn.close()

    return removed


# ── What an app keeps ────────────────────────────────────────────────────────
#
# A small key-value store per app, reached by the phone on the app's behalf
# (the app itself never talks to this host). Keyed by the app's id, which
# belongs to one profile, so nothing is shared between apps or profiles.

_DATA_SCHEMA = """
CREATE TABLE IF NOT EXISTS app_data (
    app_id     TEXT NOT NULL,
    key        TEXT NOT NULL,
    value      TEXT NOT NULL,
    size       INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (app_id, key)
);
"""


def _connect() -> sqlite3.Connection:
    conn = artifacts._connect()
    conn.executescript(_DATA_SCHEMA)

    return conn


def clean_data_key(value: Any) -> str:
    if not isinstance(value, str) or not _DATA_KEY.match(value):
        raise AppError(
            f"a key is 1 to {MAX_DATA_KEY_LENGTH} letters, digits, dot, dash, underscore or colon, "
            "starting with a letter, a digit or an underscore"
        )

    return value


def data_keys(app_id: str, profile: str) -> List[str]:
    _row_or_raise(app_id, profile)
    conn = _connect()

    try:
        return [row["key"] for row in conn.execute("SELECT key FROM app_data WHERE app_id = ? ORDER BY key", (app_id,))]
    finally:
        conn.close()


def data_get(app_id: str, profile: str, key: str) -> Any:
    """The value under a key. Raises a 404 `AppError` when there is none."""
    _row_or_raise(app_id, profile)
    key = clean_data_key(key)
    conn = _connect()

    try:
        row = conn.execute("SELECT value FROM app_data WHERE app_id = ? AND key = ?", (app_id, key)).fetchone()
    finally:
        conn.close()

    if row is None:
        raise AppError("no such key", status=404)

    return json.loads(row["value"])


def data_put(app_id: str, profile: str, key: str, value: Any) -> None:
    """Keep one JSON value. Refused past the limits; what was there stays."""
    _row_or_raise(app_id, profile)
    key = clean_data_key(key)

    try:
        text = json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError):
        raise AppError("the value must be JSON")

    size = len(text.encode("utf-8"))

    if size > MAX_DATA_VALUE_BYTES:
        raise AppError(f"{size} bytes is over the {MAX_DATA_VALUE_BYTES} byte limit for one value", status=413)

    conn = _connect()

    try:
        # Immediate, so the count and the sum are of the rows this write will
        # join and no other writer's.
        conn.isolation_level = None
        conn.execute("BEGIN IMMEDIATE")

        try:
            others = conn.execute(
                "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS total FROM app_data WHERE app_id = ? AND key != ?", (app_id, key)
            ).fetchone()

            if int(others["n"]) + 1 > MAX_DATA_KEYS:
                raise AppError(f"an app may keep at most {MAX_DATA_KEYS} keys", status=413)
            if int(others["total"]) + size > MAX_DATA_APP_BYTES:
                raise AppError(f"an app may keep at most {MAX_DATA_APP_BYTES} bytes in all", status=413)

            conn.execute(
                "INSERT OR REPLACE INTO app_data (app_id, key, value, size, updated_at) VALUES (?, ?, ?, ?, ?)",
                (app_id, key, text, size, artifacts._now_ms()),
            )
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")

            raise
    finally:
        conn.close()


def data_delete(app_id: str, profile: str, key: str) -> bool:
    _row_or_raise(app_id, profile)
    key = clean_data_key(key)
    conn = _connect()

    try:
        with conn:
            return conn.execute("DELETE FROM app_data WHERE app_id = ? AND key = ?", (app_id, key)).rowcount == 1
    finally:
        conn.close()
