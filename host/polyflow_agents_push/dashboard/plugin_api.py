"""Device registration, on the port the app already talks to.

This is the third face of the plugin, and the one that removed the worst part of
the design. `hermes_cli/web_server.py` discovers `dashboard/manifest.json`,
imports the file named by its `api` field, and mounts the `router` below under
`/api/plugins/polyflow_agents_push/` — in the *same* process and on the *same*
port
that serves `/api/ws`. So the app registers over the connection it already has,
with the credential it already has.

What that deleted (all three costs enumerated in `docs/push-relay.md` §5):

- **The second endpoint.** Registration used to go to the messaging gateway's
  webhook server on its own port. The app needed both reachable; now it needs
  one.
- **The second secret.** A webhook route is authenticated by its own HMAC key,
  generated on the host and retyped on the phone. These routes sit behind
  `auth_middleware`, which the app's existing bearer token (token mode) or
  session cookie (password/OAuth mode) already clears. Nothing new to hold.
- **The control frame on a prose channel.** `deliver_only` renders a template,
  so a registration used to ride a JSON line behind a `#handheld:` sentinel.
  This is an ordinary POST body.

Two things about how this module is loaded, both load-bearing:

**It is imported standalone, not as part of a package.** The loader calls
`importlib.util.spec_from_file_location` with a flat module name, so
`from . import devices` — what `adapter.py` does — raises here. `_sibling()`
below rebuilds the parent as a real package so the shared modules import
normally, including *their* relative imports.

**Its `devices` may be a second copy of the module** already loaded by the
platform face in this process. That is harmless and by design: the registry
lives on disk precisely because the plugin's faces load in different processes
and can never share memory (see `devices.py`).
"""

from __future__ import annotations

import asyncio
import base64
import importlib
import importlib.util
import json
import logging
import sys
from pathlib import Path
from typing import Any, Dict

from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse

logger = logging.getLogger(__name__)

router = APIRouter()

# The plugin root, one level up from `dashboard/`.
_PLUGIN_ROOT = Path(__file__).resolve().parent.parent
# Deliberately *not* the installed package's own name. When this plugin is
# pip-installed, `polyflow_agents_push` is already importable from
# site-packages, and registering a second module under that name in
# `sys.modules` would shadow it. The suffix keeps the two apart — and the
# file-path load below is what makes this work for a `--copy` install or a
# scp'd working copy, where there is no installed package to import at all.
_PACKAGE = "polyflow_agents_push_plugin"


def _sibling(name: str) -> Any:
    """Import a module from the plugin root as part of a synthetic package.

    Registering the parent with `submodule_search_locations` is what makes
    `push.py`'s own `from . import devices` resolve. Loading each file flat
    would import `devices` twice under two names and give `push` a broken
    relative import.
    """
    if _PACKAGE not in sys.modules:
        spec = importlib.util.spec_from_file_location(
            _PACKAGE,
            _PLUGIN_ROOT / "__init__.py",
            submodule_search_locations=[str(_PLUGIN_ROOT)],
        )

        if spec is None or spec.loader is None:
            raise ImportError(f"could not load {_PACKAGE} from {_PLUGIN_ROOT}")

        module = importlib.util.module_from_spec(spec)
        # Before exec: a submodule importing its own package must find it.
        sys.modules[_PACKAGE] = module

        try:
            spec.loader.exec_module(module)
        except Exception:
            sys.modules.pop(_PACKAGE, None)
            raise

    return importlib.import_module(f"{_PACKAGE}.{name}")


devices = _sibling("devices")
push = _sibling("push")
artifacts = _sibling("artifacts")
apps = _sibling("apps")
projects = _sibling("projects")
handoff = _sibling("handoff")
thumbnails = _sibling("thumbnails")
charm_bridge = _sibling("charm.bridge")
charm_gate = _sibling("charm.gate")
charm_store = _sibling("charm.store")


def _redacted(device: Dict[str, Any]) -> Dict[str, Any]:
    """One device, without the thing that can be used to push to it.

    A push token is a bearer credential for someone's lock screen. This endpoint
    exists so a person can confirm their phone registered, which needs a tail,
    not the token.
    """
    token = str(device.get("token") or "")

    return {
        "tokenTail": token[-8:].rstrip("]") if token else "",
        "agentId": device.get("agentId", ""),
        "platform": device.get("platform", ""),
        "label": device.get("label", ""),
        "prefs": device.get("prefs", {}),
        "registeredAt": device.get("registeredAt", 0),
    }


@router.get("/devices")
async def list_devices() -> Dict[str, Any]:
    """What this host would push to. Tokens are redacted."""
    return {"devices": [_redacted(d) for d in devices.load()]}


@router.post("/devices")
async def register_device(body: dict) -> Dict[str, Any]:
    """Add or refresh one device.

    Idempotent by token, because the app calls this on every launch: Expo
    rotates push tokens, and a registry keyed on a stale one pushes into the
    void with no error anyone sees.
    """
    token = str(body.get("token") or "").strip()

    if not token:
        raise HTTPException(status_code=400, detail="token is required")

    prefs = body.get("prefs")

    registered = devices.register(
        token,
        # The *app's* id for this agent, not anything this host knows. Echoed
        # back on every push as the fallback routing signal — the firing
        # profile stamped by `push._send_now` is the primary one.
        agent_id=str(body.get("agentId") or ""),
        platform=str(body.get("platform") or ""),
        label=str(body.get("label") or ""),
        prefs=prefs if isinstance(prefs, dict) else None,
    )

    if not registered:
        # `devices.register` only refuses a token that is not an Expo push
        # token, which is a bad request rather than a host failure.
        raise HTTPException(status_code=400, detail="not an Expo push token")

    return {"ok": True, "devices": len(devices.load())}


@router.delete("/devices")
async def unregister_device(body: dict) -> Dict[str, Any]:
    """Stop pushing to one device.

    Half a revocation, like credential removal: delivery stops, but nothing
    about the host's own state is invalidated by a phone forgetting.
    """
    token = str(body.get("token") or "").strip()

    if not token:
        raise HTTPException(status_code=400, detail="token is required")

    return {"ok": devices.unregister(token)}


@router.post("/test")
async def send_test(body: dict | None = None) -> Dict[str, Any]:
    """Push a test notification to every registered device.

    Worth a route of its own: the whole delivery path — registry, Expo, APNs or
    FCM, the phone's notification settings — is otherwise only exercised by an
    approval firing at an unpredictable moment, which is a miserable way to find
    out that step four of six is misconfigured.
    """
    targets = devices.load()

    if not targets:
        raise HTTPException(status_code=404, detail="no devices registered")

    label = str((body or {}).get("label") or "Polyflow Agents")

    # Deliberately `approvals`: it is the one kind that ignores per-device
    # preferences, so a test cannot be silently swallowed by a toggle and read
    # as a broken host.
    push.notify(
        kind="approvals",
        title=label,
        body="Test notification — push is working.",
        data={"test": True},
    )

    return {"ok": True, "devices": len(targets)}


# ---------------------------------------------------------------------------
# Artifacts — files a conversation produced, kept where the app can reach them.
#
# The store and the capture live in `artifacts.py`; these routes are the app's
# side of it (`docs/artifacts.md` §4). Behind the same auth as everything else
# here, which is also what stops `/share/{token}` from being a public link
# today — §5 of that document says why, and why this plugin does not route
# around the gate.
# ---------------------------------------------------------------------------

_ARTIFACT_KINDS = set(artifacts.KINDS)
# Longest a share link may be asked to live. A year is "until revoked" with a
# number on it; anything longer is a request to never expire, which is what
# omitting the field already means.
_MAX_SHARE_HOURS = 24 * 365


def _route_prefix(request: Request, tail: str) -> str:
    """This router's mount, from the request's own path rather than a guess.

    A share URL has to name the same prefix Hermes mounted the router under,
    and that is the plugin's *name* as the manifest declares it — the very
    contract the README warns can drift. Reading it off the path that reached
    this handler is the one way to be right about it.
    """
    path = request.url.path
    cut = path.find(tail)
    prefix = path[:cut] if cut >= 0 else path.rstrip("/")

    return f"{str(request.base_url).rstrip('/')}{prefix}"


def _artifact_or_404(artifact_id: str) -> Dict[str, Any]:
    row = artifacts.get(artifact_id)

    if row is None:
        raise HTTPException(status_code=404, detail="artifact not found")

    return row


def _version_or_404(artifact_id: str, v: int | None) -> Dict[str, Any]:
    """The row whose bytes `?v=` asks for: the artifact itself, or one of its kept versions.

    The app has always sent `?v={version}` on the bytes routes so the HTTP
    cache under `fetch` keys a rewrite as a new URL (`docs/artifacts.md` §4);
    this is where the query stops being ignored. No `v`, or the live version,
    is the artifact. An earlier version is served from the archive when it
    was kept and is a 404 when not — never the current bytes under an old
    number, which a cache would then keep for a day as that version.
    """
    row = _artifact_or_404(artifact_id)

    if v is None or int(v) == int(row.get("version") or 1):
        return row

    kept = artifacts.get_version(artifact_id, int(v))

    if kept is None:
        raise HTTPException(status_code=404, detail="that version of the artifact was not kept")

    return kept


# Types a browser runs script from when it opens them as a page.
_ACTIVE_MIME_TYPES = frozenset({"text/html", "application/xhtml+xml", "image/svg+xml", "text/xml", "application/xml"})


def _serve(row: Dict[str, Any], *, download: bool) -> FileResponse:
    path = artifacts.file_path(row)

    if not path.is_file():
        # The row outlived its bytes — a hand-edited store, or a disk that
        # filled mid-copy. A 410 says "was here", which is more useful than a
        # 404 that reads as a bad id.
        raise HTTPException(status_code=410, detail="artifact bytes are missing")

    headers = {
        "X-Content-Type-Options": "nosniff",
        # The bytes for a given id and version never change, so a client
        # may keep them; a rewrite bumps the version and the URL with it.
        "Cache-Control": "private, max-age=86400",
        "ETag": f'"{row["sha256"]}"',
    }

    # A page the agent wrote, opened in a browser that is signed in to this
    # host, would otherwise be a page *on this host's origin*: its script
    # could call every route here as the person. `sandbox` gives it an origin
    # of its own instead. Scripts still run, so a report with a chart in it
    # still draws. Only for types that can carry script: a sandboxed PDF is
    # one some browsers refuse to show at all.
    if str(row["mime_type"]).split(";")[0].strip().lower() in _ACTIVE_MIME_TYPES:
        headers["Content-Security-Policy"] = "sandbox allow-scripts allow-popups"

    return FileResponse(
        path=str(path),
        media_type=str(row["mime_type"]),
        filename=str(row["name"]),
        content_disposition_type="attachment" if download else "inline",
        headers=headers,
    )


@router.get("/artifacts")
async def list_artifacts(
    request: Request,
    session: str | None = None,
    kind: str | None = None,
    limit: int = 50,
    offset: int = 0,
    profile: str | None = None,
    project: str | None = None,
) -> Dict[str, Any]:
    """Newest first. `session` is the *stored* id the app opens a chat by.

    `project` asks for what a project has produced: the artifacts of every
    conversation it has had, the current one and the ones it started fresh
    from. A project this profile does not have is a 404.

    `profile` is the one the phone names on every request. It only decides
    which apps are listed — an app opens under the agent that built it and
    no other (`apps.py`) — and every other artifact is listed as before.
    """
    if kind is not None and kind not in _ARTIFACT_KINDS:
        raise HTTPException(status_code=400, detail=f"kind must be one of {sorted(_ARTIFACT_KINDS)}")

    session_ids = None

    if project:
        session_ids = projects.sessions_of(_project_profile(profile, None), project)

        if session_ids is None:
            raise HTTPException(status_code=404, detail="no such project")

    rows, total = artifacts.list_rows(
        session_id=session or None,
        kind=kind,
        limit=limit,
        offset=offset,
        profile=_app_profile(profile),
        session_ids=session_ids,
    )
    share_base = _route_prefix(request, "/artifacts")

    return {"artifacts": [artifacts.to_public(row, share_base) for row in rows], "total": total}


@router.get("/artifacts/{artifact_id}")
async def get_artifact(artifact_id: str, request: Request) -> Dict[str, Any]:
    return artifacts.to_public(_artifact_or_404(artifact_id), _route_prefix(request, "/artifacts"))


@router.get("/artifacts/{artifact_id}/versions")
async def artifact_versions(artifact_id: str, request: Request) -> Dict[str, Any]:
    """The kept earlier versions, newest first (`docs/artifacts.md` §4.2). The live one is the artifact."""
    rows = artifacts.list_versions(artifact_id)

    if rows is None:
        raise HTTPException(status_code=404, detail="artifact not found")

    return {"versions": rows, "total": len(rows)}


@router.get("/artifacts/{artifact_id}/content")
async def artifact_content(artifact_id: str, download: bool = False, v: int | None = None) -> FileResponse:
    """The bytes. Inline by default so an image renders; `?download=1` for a save-as; `?v=` for a kept version."""
    return _serve(_version_or_404(artifact_id, v), download=download)


@router.get("/artifacts/{artifact_id}/thumbnail")
async def artifact_thumbnail(artifact_id: str, v: int | None = None) -> FileResponse:
    """A first-page PNG, rendered on the host the first time it is asked for.

    404 when nothing here can render this kind of file — the app shows a glyph
    instead. Off the event loop: a cold LibreOffice takes seconds, and every
    other request on this server would otherwise wait for it. `?v=` names a
    kept version, rendered and cached on its own.
    """
    row = _version_or_404(artifact_id, v)

    # An app's bytes are its manifest, and a picture of JSON is not a picture
    # of the app. The phone draws its own tile for one.
    if row.get("kind") == "app":
        raise HTTPException(status_code=404, detail="no thumbnail for an app")

    path = await asyncio.to_thread(thumbnails.ensure, row)

    if path is None:
        raise HTTPException(status_code=404, detail="no thumbnail for this artifact")

    return FileResponse(
        path=str(path),
        media_type="image/png",
        headers={
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, max-age=86400",
            "ETag": f'"{row["sha256"]}-thumb"',
        },
    )


@router.post("/artifacts")
async def upload_artifact(body: dict, request: Request) -> Dict[str, Any]:
    """The app filing a picture it sent.

    A JSON data URL rather than multipart, for the same reason Hermes's own
    `/api/files/upload` takes one: nothing here may depend on `python-multipart`
    being installed in a venv this plugin does not own. The phone downscaled
    the image before sending it, so the base64 tax is paid on a few hundred KB.

    `name` is the filename the *host* stored the upload under — what a reloaded
    transcript refers to it by — so the app can match the two on the next open.
    `title`, if sent, is what the app calls it; otherwise the store makes one.
    """
    name = str(body.get("name") or "").strip()
    data_url = str(body.get("dataUrl") or "")

    if not name:
        raise HTTPException(status_code=400, detail="name is required")
    if not data_url.startswith("data:") or ";base64," not in data_url:
        raise HTTPException(status_code=400, detail="dataUrl must be a base64 data URL")

    header, _, payload = data_url.partition(",")
    declared = header[5:].split(";")[0] or None

    try:
        data = base64.b64decode(payload, validate=True)
    except Exception:
        raise HTTPException(status_code=400, detail="dataUrl is not valid base64")

    origin = str(body.get("origin") or "upload")

    try:
        stored = artifacts.record(
            data=data,
            name=name,
            session_id=str(body.get("sessionId") or "") or None,
            origin=origin,
            tool=None,
            source_path=None,
            mime_type=str(body.get("mimeType") or "") or declared,
            title=str(body.get("title") or "") or None,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    return {"ok": True, "artifact": artifacts.to_public(artifacts.get(stored["id"]), _route_prefix(request, "/artifacts"))}


@router.patch("/artifacts/{artifact_id}")
async def retitle_artifact(artifact_id: str, body: dict, request: Request) -> Dict[str, Any]:
    """Rename: `{title}`. An empty or null title hands naming back to the file (`docs/artifacts.md` §4.3).

    The only field a person may change about an artifact — the name is the
    file's, the kind and size are the bytes', the session is history — so
    this is a PATCH with one key rather than a route per field.
    """
    if "title" not in body:
        raise HTTPException(status_code=400, detail="title is required (null or empty to clear it)")

    title = body.get("title")

    if title is not None and not isinstance(title, str):
        raise HTTPException(status_code=400, detail="title must be a string or null")

    row = artifacts.retitle(artifact_id, title)

    if row is None:
        raise HTTPException(status_code=404, detail="artifact not found")

    return {"ok": True, "artifact": artifacts.to_public(row, _route_prefix(request, "/artifacts"))}


@router.delete("/artifacts/{artifact_id}")
async def delete_artifact(artifact_id: str) -> Dict[str, Any]:
    # Through `apps`, which removes an app's files and what it kept along
    # with the row; for any other artifact it is the same delete as before.
    if not apps.delete(artifact_id):
        raise HTTPException(status_code=404, detail="artifact not found")

    return {"ok": True}


@router.post("/artifacts/{artifact_id}/share")
async def share_artifact(artifact_id: str, request: Request, body: dict | None = None) -> Dict[str, Any]:
    """Mint a share token, or return the one that is live. `{expiresInHours?}`."""
    hours = (body or {}).get("expiresInHours")
    expires_in = None

    if hours is not None:
        try:
            hours = float(hours)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="expiresInHours must be a number")

        if hours <= 0 or hours > _MAX_SHARE_HOURS:
            raise HTTPException(status_code=400, detail=f"expiresInHours must be between 0 and {_MAX_SHARE_HOURS}")

        expires_in = int(hours * 3600)

    row = artifacts.share(artifact_id, expires_in_seconds=expires_in)

    if row is None:
        raise HTTPException(status_code=404, detail="artifact not found")

    public = artifacts.to_public(row, _route_prefix(request, "/artifacts"))

    return {"ok": True, "share": public["share"], "artifact": public}


@router.delete("/artifacts/{artifact_id}/share")
async def unshare_artifact(artifact_id: str) -> Dict[str, Any]:
    if not artifacts.unshare(artifact_id):
        raise HTTPException(status_code=404, detail="artifact not found")

    return {"ok": True}


@router.get("/share/{token}")
async def open_share(token: str, download: bool = False) -> FileResponse:
    """The bytes, by token alone.

    Unknown, revoked and expired all answer 404: a link that has stopped
    working should not say which of the three it is. Sits behind the host's
    auth gate like every other route here — see `docs/artifacts.md` §5 for
    exactly what that means for "anyone with the link".
    """
    row = artifacts.by_share_token(token)

    if row is None:
        raise HTTPException(status_code=404, detail="no such share")

    return _serve(row, download=download)


# ---------------------------------------------------------------------------
# Apps — small pages the agent builds and the phone runs (`apps.py`,
# `docs/artifacts.md` §8).
#
# The agent makes them through its tools; these routes are how the phone
# fetches one and keeps its data. An app's own page never calls them: it runs
# in a web view with no way to this host, and the phone asks on its behalf
# over the connection it already has. Each app belongs to the profile whose
# agent built it, named by `?profile=` like everywhere else, and a request
# under another profile finds nothing.
#
# There is no route for an app to ask the agent something. The phone does
# that through an ordinary session, so it passes every gate a conversation
# does and nothing here can start a turn.
# ---------------------------------------------------------------------------


def _request_profile(query: str | None) -> str | None:
    """The profile a request is about: the one it names, else the one it is running under.

    The app names its agent with `?profile=` on every request. Hermes reads
    that to choose where the request is served, and a profile that has this
    plugin of its own is served by its own plugin host — where the parameter
    cannot be relied on to arrive, and where "no profile named" used to be
    read as the default one. So the cloud agent's requests were answered as
    the private agent's. A request that names nothing is about the profile
    it is running under, which in the main process is the default one, as
    before.
    """
    if query is not None:
        return query

    return devices.current_profile_name()


def _app_profile(query: str | None) -> str:
    try:
        return apps.normalize_profile(_request_profile(query))
    except apps.AppError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc))


def _app_call(function: Any, *args: Any, **kwargs: Any) -> Any:
    """Run one store call, turning its refusals into the HTTP answers they name."""
    try:
        return function(*args, **kwargs)
    except apps.AppError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc))


@router.get("/apps")
async def list_apps(profile: str | None = None) -> Dict[str, Any]:
    """This profile's apps, newest first, without their file lists."""
    return {"apps": _app_call(apps.list_apps, _app_profile(profile))}


@router.get("/apps/{app_id}")
async def app_manifest(app_id: str, v: int | None = None, profile: str | None = None) -> Dict[str, Any]:
    """The manifest: name, entry, files with their sizes and hashes, and the domains asked for. `?v=` for a kept version."""
    return _app_call(apps.manifest, app_id, _app_profile(profile), v)


@router.get("/apps/{app_id}/files/{path:path}")
async def app_file(app_id: str, path: str, v: int | None = None, profile: str | None = None) -> FileResponse:
    """One file of the app, as that version had it.

    Only ever fetched by the phone, which checks the hash and loads the file
    from its own disk. It is still agent-written HTML served from the
    host's own address, so it is sent as a download under a policy that runs
    nothing: opened in a browser signed in to this host, it must not be able
    to act as that person.
    """
    target, item, mime = _app_call(apps.file_entry, app_id, _app_profile(profile), path, v)

    return FileResponse(
        path=str(target),
        media_type=mime,
        filename=path.rsplit("/", 1)[-1],
        content_disposition_type="attachment",
        headers={
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox; default-src 'none'",
            # A path and version always name the same bytes.
            "Cache-Control": "private, max-age=86400",
            "ETag": f'"{item["sha256"]}"',
        },
    )


@router.get("/apps/{app_id}/data")
async def app_data_keys(app_id: str, profile: str | None = None) -> Dict[str, Any]:
    """The keys this app has kept."""
    return {"keys": _app_call(apps.data_keys, app_id, _app_profile(profile))}


@router.get("/apps/{app_id}/data/{key}")
async def app_data_get(app_id: str, key: str, profile: str | None = None) -> Dict[str, Any]:
    """`{value}`; 404 when the key holds nothing."""
    return {"value": _app_call(apps.data_get, app_id, _app_profile(profile), key)}


@router.put("/apps/{app_id}/data/{key}")
async def app_data_put(app_id: str, key: str, request: Request, profile: str | None = None) -> Dict[str, Any]:
    """Keep `{value}` — any JSON — under the key. 413 past the limits (`apps.py`)."""
    scope = _app_profile(profile)
    raw = await request.body()

    # Refused before it is parsed: the largest value plus its wrapper.
    if len(raw) > apps.MAX_DATA_VALUE_BYTES + 1024:
        raise HTTPException(status_code=413, detail="the value is too large")

    try:
        body = json.loads(raw)
    except ValueError:
        raise HTTPException(status_code=400, detail="expected a JSON object")

    if not isinstance(body, dict) or "value" not in body:
        raise HTTPException(status_code=400, detail="value is required")

    _app_call(apps.data_put, app_id, scope, key, body["value"])

    return {"ok": True}


@router.delete("/apps/{app_id}/data/{key}")
async def app_data_delete(app_id: str, key: str, profile: str | None = None) -> Dict[str, Any]:
    """Forget one key. `ok` either way; `removed` says whether it was there."""
    return {"ok": True, "removed": _app_call(apps.data_delete, app_id, _app_profile(profile), key)}


# ---------------------------------------------------------------------------
# Projects — a name and one ongoing conversation each (`projects.py`).
#
# Kept on the host so every device opens onto the same ones. Each list belongs
# to a profile, named the way every other request names it: `?profile=`, left
# out for the default profile. A body may name it instead. A project only
# points at a session; nothing here creates or deletes one.
# ---------------------------------------------------------------------------


def _project_profile(query: str | None, body: Dict[str, Any] | None = None) -> str:
    """Which profile's projects a request is about. The body's word wins over the query's."""
    chosen = body.get("profile") if body is not None and "profile" in body else _request_profile(query)

    try:
        return projects.normalize_profile(chosen)
    except projects.ProjectError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc))


def _can_hand_off(scope: str) -> bool:
    """Whether this profile's agent can hand a task to the cloud agent: the private one, with a cloud agent connected."""
    return scope == "" and handoff.available()


def _project_view(row: Dict[str, Any], scope: str) -> Dict[str, Any]:
    """A project as the phone is told of it.

    `handoff` is there only where a hand-off can happen. The phone draws the
    setting when the field is present, so an agent with nothing to hand off
    to shows no setting for it.
    """
    if _can_hand_off(scope):
        return row

    return {key: value for key, value in row.items() if key != "handoff"}


@router.get("/projects")
async def list_projects(profile: str | None = None) -> Dict[str, Any]:
    """General first, then most recently changed."""
    scope = _project_profile(profile)

    return {"projects": [_project_view(row, scope) for row in projects.list_projects(scope)]}


@router.post("/projects")
async def create_project(body: dict, profile: str | None = None) -> Dict[str, Any]:
    """`{name, profile?}`. Names need not be unique; ids are."""
    scope = _project_profile(profile, body)

    try:
        return {"ok": True, "project": _project_view(projects.create(scope, body.get("name")), scope)}
    except projects.ProjectError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc))


@router.patch("/projects/{project_id}")
async def update_project(project_id: str, body: dict, profile: str | None = None) -> Dict[str, Any]:
    """Any of `{name, sessionId, handoff}`; a null `sessionId` starts the project's conversation over.

    `handoff` is `ask`, `allow` or `never`: what this project's conversation
    may hand to the cloud agent (`handoff.py`). General cannot be `allow`.
    """
    scope = _project_profile(profile, body)

    if "name" not in body and "sessionId" not in body and "handoff" not in body:
        raise HTTPException(status_code=400, detail="name, sessionId or handoff is required")
    if "handoff" in body and not _can_hand_off(scope):
        raise HTTPException(status_code=409, detail="this agent has no cloud agent to hand off to")

    try:
        row = projects.update(
            scope,
            project_id,
            **({"name": body["name"]} if "name" in body else {}),
            **({"session_id": body["sessionId"]} if "sessionId" in body else {}),
            **({"handoff": body["handoff"]} if "handoff" in body else {}),
        )
    except projects.ProjectError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc))

    if row is None:
        raise HTTPException(status_code=404, detail="project not found")

    return {"ok": True, "project": _project_view(row, scope)}


@router.delete("/projects/{project_id}")
async def delete_project(project_id: str, profile: str | None = None) -> Dict[str, Any]:
    """Forget the project. Its conversation stays where it was."""
    scope = _project_profile(profile)

    try:
        removed = projects.delete(scope, project_id)
    except projects.ProjectError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc))

    if not removed:
        raise HTTPException(status_code=404, detail="project not found")

    return {"ok": True}


# ---------------------------------------------------------------------------
# Hand-offs — a task the private agent wants to send to the cloud agent,
# waiting for the person to read it (`handoff.py`, `docs/architecture.md`
# §7.22).
#
# The tool call that made one is blocked until it is answered here. These two
# routes are the whole of the phone's side: read what is waiting, with the
# exact text, and answer it. Neither starts a hand-off, and nothing here can
# change the text of one.
# ---------------------------------------------------------------------------


@router.get("/handoffs")
async def list_handoffs(session: str | None = None, profile: str | None = None) -> Dict[str, Any]:
    """`{available, pending}`: whether this agent can hand off at all, and what is waiting on the person.

    Only the private agent hands off, so another profile is told `available:
    false` and shown nothing.
    """
    scope = _project_profile(profile)

    if scope != "":
        return {"available": False, "pending": []}

    return {"available": handoff.available(), "pending": handoff.pending(session or None)}


@router.post("/handoffs/{handoff_id}")
async def answer_handoff(handoff_id: str, body: dict) -> Dict[str, Any]:
    """`{decision: "allow" | "deny", sha256}`. Allowing takes the hash that came with the text that was read."""
    try:
        return {"ok": True, **handoff.decide(handoff_id, body.get("decision"), body.get("sha256"))}
    except handoff.HandoffError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc))


# ── Charm (docs/charm.md) ────────────────────────────────────────────────────


class _FastAPITransport:
    """The bridge's `Transport`, over a Starlette WebSocket."""

    def __init__(self, websocket: WebSocket) -> None:
        self.ws = websocket

    async def recv(self) -> Any:
        try:
            message = await self.ws.receive()
        except (WebSocketDisconnect, RuntimeError):
            return None

        if message.get("type") == "websocket.disconnect":
            return None
        if message.get("text") is not None:
            return ("text", message["text"])
        if message.get("bytes") is not None:
            return ("bytes", message["bytes"])

        return None

    async def send_text(self, text: str) -> None:
        await self.ws.send_text(text)

    async def send_bytes(self, data: bytes) -> None:
        await self.ws.send_bytes(data)

    async def close(self, code: int = 1000) -> None:
        try:
            await self.ws.close(code)
        except RuntimeError:
            pass


@router.websocket("/charm/ws")
async def charm_socket(websocket: WebSocket) -> None:
    """One charm. The device authenticates in its `hello` frame with the token
    `polyflow_agents_push charm pair` minted, whether or not the host's own
    auth gate also covers this upgrade (docs/charm.md §3.2)."""
    await websocket.accept()
    await charm_bridge.get_bridge().serve(_FastAPITransport(websocket))


@router.post("/charm/proposals")
async def charm_propose(request: Request) -> Dict[str, Any]:
    """Offer a card to the gate directly: for scripts, tests and the curious.

    The body is a proposal (`charm/gate.py::Proposal`), or `{"revoke": key}`.
    """
    body = await request.json()

    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="expected a JSON object")

    bridge = charm_bridge.get_bridge()
    bridge.start()

    if body.get("revoke"):
        await bridge.revoke_key(str(body["revoke"]))
        return {"ok": True}

    try:
        proposal = charm_gate.Proposal.from_dict(body)
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"not a proposal: {exc}") from exc

    card = await bridge.propose(proposal)

    return {"ok": True, "card": card, "delivered": card is not None}


@router.get("/charm/status")
async def charm_status() -> Dict[str, Any]:
    """Connected charms and the gate's counters. No tokens, no credentials."""
    return charm_bridge.get_bridge().status()
