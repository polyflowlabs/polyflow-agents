"""The agent's own tools for making things the phone can open (`docs/artifacts.md` §8).

Six tools in one toolset, `apps`:

    app_create        make an app from its files
    app_update        change one: a new version
    app_read          list an app's files, or read one, so it can be edited later
    app_list          what apps this agent has made
    app_ui_reference  how to use the UI files the phone puts beside every app
    artifact_save     keep one file as an ordinary artifact

**They carry content, not paths.** The capture hook in `adapter.py` reads the
file a `write_file` call names off this machine's disk — which is right when
the agent's files are on this machine, and finds nothing when they are not.
In the bundle the cloud agent's files are in the sandbox container and the
private agent has no file tools at all, so nothing was ever captured there.
A tool that is handed the content has no disk to disagree with.

**They only write into this plugin's store.** Nothing here reads the
knowledge store, runs anything or opens a connection, which is what lets
both of the bundle's agents have them.

Hermes calls a handler as `handler(args, **kwargs)` (`tools/registry.py`,
`dispatch`) with `task_id`, `session_id` and `user_task` among the keywords,
and takes a string back. Every handler here answers JSON, and an error is
`{"error": …}` in words the model can act on — a refusal it cannot read is a
refusal it repeats.
"""

from __future__ import annotations

import base64
import binascii
import json
import logging
from typing import Any, Callable, Dict, List, Optional

from . import apps, artifacts, devices, push, ui_reference

logger = logging.getLogger(__name__)

TOOLSET = "apps"

# The longest text `app_read` hands back for one file. The limit for a file
# is higher, but a tool result is read by the model in full.
MAX_READ_CHARS = 200_000

_BRIDGE_NOTES = (
    "The app runs on the person's phone, full screen, in a sealed web view. "
    "It has NO network access of its own: fetch, XMLHttpRequest, WebSocket, images, fonts and scripts from "
    "the internet are all blocked, so put every script, style and picture in `files` and never link a CDN. "
    "To reach an outside API, list its hostname in `domains` (hostnames only, like api.example.com or "
    "*.example.com; https only). The person is asked to allow each domain and may refuse, so the app must "
    "still work, or say what is missing, when a request fails. "
    "Load code with plain `<script src=\"app.js\"></script>` tags or inline `<script>`: ES modules "
    "(`type=\"module\"`, `import`), web workers, iframes, `eval` and forms that submit do not work, and the "
    "app cannot fetch() its own files, so keep data in a .js file rather than a .json one. "
    "Cookies, localStorage and IndexedDB are not available or do not last. Use the bridge instead, "
    "`window.polyflow`, every call returning a Promise: "
    "`polyflow.storage.get(key)` (null when missing), `polyflow.storage.set(key, value)` (any JSON value, "
    "64 KB each), `polyflow.storage.remove(key)`, `polyflow.storage.keys()`; "
    "`polyflow.ask(prompt)` sends text to you, the agent, in a separate conversation and resolves with your "
    "reply as a string (slow, and limited to 20 per opening, so use it sparingly); "
    "`polyflow.app.info()` resolves with `{id, name, version, theme}` where theme is 'light' or 'dark'; "
    "`polyflow.close()` closes the app. "
    "Design for a phone: add `<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">`, "
    "use large touch targets, and follow the theme."
)

_UI = ui_reference.REFERENCE

# What the model is always told about the UI runtime (`docs/artifacts.md`
# §8.7). Short on purpose: it is in the context of every turn, and the
# smallest model that reads it has little to spare. The whole of it — every
# component, its props, an example each — is behind `app_ui_reference`. The
# example is the one the reference holds, so it is the one the tests render.
_UI_NOTES = (
    "BUILD THE INTERFACE WITH THE POLYFLOW UI FILES unless asked for something else. The phone puts "
    "`polyflow-ui.css` and `polyflow-ui.js` beside every app: link them, and never put files with those names in "
    "`files`. They give the page React, a set of components and the `html` tagged template, so there is no JSX and "
    "no build step, and the page follows the phone's light or dark theme by itself. A complete app is two files. "
    "index.html:\n" + _UI["guide"]["example"]["index.html"] + "\napp.js:\n" + _UI["guide"]["example"]["app.js"] + "\n"
    "In `html`, a component is `<${Name} …>…<//>` and a value is `name=${value}`. Buttons take `onPress` (not "
    "onClick) and `isDisabled`; `variant` is 'primary', 'secondary', 'success', 'error', 'warning', 'gray' or "
    "'transparent'. `PolyflowApp.useStored(key, initial)` is React state kept with polyflow.storage. "
    "Components: " + ", ".join(_UI["components"]) + ". "
    "Layout classes: " + ", ".join(_UI["guide"]["layout"]) + ". "
    "Call app_ui_reference with a component's name for its props and an example before you use one for the first "
    "time. Plain HTML, CSS and JavaScript without these files still work."
)

_FILES_NOTE = (
    "Object of file path → file content, for example {\"index.html\": \"<!doctype html>…\", "
    "\"app.js\": \"…\", \"css/style.css\": \"…\"}. Paths are relative, with forward slashes. "
    "Allowed types: html, css, js, mjs, json, svg, txt, md as plain text; png, jpg, jpeg, gif, webp, woff2, "
    "wasm as base64. At most 64 files, 512 KB each, 2 MB in all."
)

_DOMAINS_NOTE = (
    "Outside hostnames the app needs, for example [\"api.open-meteo.com\"]. Hostnames only: no https://, no "
    "path, no port, no IP address, nothing on the local network. At most 10. Leave out when the app needs none."
)


def _schema(name: str, description: str, properties: Dict[str, Any], required: Optional[List[str]] = None) -> Dict[str, Any]:
    parameters: Dict[str, Any] = {"type": "object", "properties": properties}

    if required:
        parameters["required"] = required

    return {"name": name, "description": description, "parameters": parameters}


APP_CREATE_SCHEMA = _schema(
    "app_create",
    "Build a small app (HTML, CSS and JavaScript files) that the person opens on their phone from Artifacts. "
    "Use it when they ask for an app, a tool, a tracker, a game, a calculator, a dashboard or anything "
    "interactive. Returns the app's id; keep it to change the app later with app_update. " + _BRIDGE_NOTES + " " + _UI_NOTES,
    {
        "name": {"type": "string", "description": "Short name shown on the phone, like \"Habit tracker\"."},
        "description": {"type": "string", "description": "One sentence on what the app does."},
        "files": {"type": "object", "description": _FILES_NOTE, "additionalProperties": {"type": "string"}},
        "entry": {"type": "string", "description": "The page that opens first. Default index.html."},
        "domains": {"type": "array", "items": {"type": "string"}, "description": _DOMAINS_NOTE},
    },
    ["name", "files"],
)

APP_UPDATE_SCHEMA = _schema(
    "app_update",
    "Change an app you made. Send only what changes: files not named stay as they are. Makes a new version, "
    "which the phone loads the next time the app is opened. Read the current files with app_read first if you "
    "do not have them. The rules of app_create apply.",
    {
        "id": {"type": "string", "description": "The app's id, from app_create or app_list."},
        "files": {
            "type": "object",
            "description": "Object of file path → new content. A path set to null removes that file. " + _FILES_NOTE,
            "additionalProperties": {"type": ["string", "null"]},
        },
        "name": {"type": "string", "description": "A new name. Leave out to keep the name."},
        "description": {"type": "string", "description": "A new description. Leave out to keep it."},
        "entry": {"type": "string", "description": "A new first page. Leave out to keep it."},
        "domains": {
            "type": "array",
            "items": {"type": "string"},
            "description": "The whole new list of outside hostnames; it replaces the old one. Leave out to keep it. "
            "The person is asked again about any domain they have not yet allowed. " + _DOMAINS_NOTE,
        },
    },
    ["id"],
)

APP_READ_SCHEMA = _schema(
    "app_read",
    "Look at an app you made. Without `path`: its name, version, domains and the list of its files. "
    "With `path`: that file's content (text as text, pictures and other binary files as base64).",
    {
        "id": {"type": "string", "description": "The app's id, from app_create or app_list."},
        "path": {"type": "string", "description": "One file to read, like index.html. Leave out to list the files."},
    },
    ["id"],
)

APP_LIST_SCHEMA = _schema(
    "app_list",
    "List the apps you have made for this person, newest first, with their ids.",
    {},
)

APP_UI_REFERENCE_SCHEMA = _schema(
    "app_ui_reference",
    "How to use the Polyflow UI files that are beside every app (polyflow-ui.js, polyflow-ui.css). Without "
    "`component`: how to set a page up, the helpers, the layout classes, the icons, and every component with one "
    "line on what it is. With `component`: that component's props and a complete example to copy. Call it before "
    "you use a component for the first time.",
    {"component": {"type": "string", "description": "A component's name, like Button, Select or Modal. Leave out for the overview."}},
)

ARTIFACT_SAVE_SCHEMA = _schema(
    "artifact_save",
    "Keep one finished file where the person can open it on their phone: a report, a page, a table, a picture. "
    "Use it for anything you made for them to read or keep, with the whole content passed here. Saving the same "
    "name again in this conversation replaces it and keeps the earlier version. For something interactive, use "
    "app_create instead.",
    {
        "name": {"type": "string", "description": "The file name with its extension, like trip-plan.md or budget.csv."},
        "content": {"type": "string", "description": "The whole file. Plain text, unless `encoding` is base64."},
        "mime_type": {"type": "string", "description": "The file's type, like text/markdown. Leave out to go by the name."},
        "encoding": {"type": "string", "enum": ["text", "base64"], "description": "base64 for a picture or other binary file. Default text."},
    },
    ["name", "content"],
)


# ── Handlers ─────────────────────────────────────────────────────────────────


def _answer(payload: Dict[str, Any]) -> str:
    return json.dumps(payload, ensure_ascii=False)


def _profile() -> str:
    """The profile this tool call is running under, as `apps.py` names it. Read on the turn's own thread."""
    return apps.normalize_profile(devices.current_profile_name())


def _arguments(args: Any) -> Dict[str, Any]:
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            args = {}

    return args if isinstance(args, dict) else {}


def _announce(row_id: str, title: str, tool: str, session_id: str) -> None:
    """Tell the phone, the way the capture hook does for a written file. Never raises."""
    try:
        push.notify(
            kind="artifacts",
            title="App ready" if tool.startswith("app_") else "Artifact ready",
            body=title[:140],
            data={"sessionId": session_id, "tool": tool, "artifactId": row_id, "artifactCount": 1},
        )
    except Exception:
        logger.debug("[polyflow_agents_push] could not push about %s", row_id, exc_info=True)


def _summary(manifest: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": manifest["id"],
        "name": manifest["name"],
        "version": manifest["version"],
        "entry": manifest["entry"],
        "files": [item["path"] for item in manifest["files"]],
        "domains": manifest["domains"],
    }


def _guarded(handler: Callable[..., Dict[str, Any]]) -> Callable[..., str]:
    """A handler that always answers JSON: a refusal as `{"error"}`, and nothing raised into the turn."""

    def wrapped(args: Any = None, **kwargs: Any) -> str:
        try:
            return _answer(handler(_arguments(args), **kwargs))
        except apps.AppError as exc:
            return _answer({"error": str(exc)})
        except ValueError as exc:
            return _answer({"error": str(exc)})
        except Exception as exc:
            logger.warning("[polyflow_agents_push] %s failed", getattr(handler, "__name__", "tool"), exc_info=True)

            return _answer({"error": f"the app store failed: {type(exc).__name__}"})

    wrapped.__name__ = getattr(handler, "__name__", "tool")

    return wrapped


def _app_create(args: Dict[str, Any], **kwargs: Any) -> Dict[str, Any]:
    session_id = str(kwargs.get("session_id") or "")
    manifest = apps.create(
        profile=_profile(),
        name=args.get("name"),
        description=args.get("description"),
        files=args.get("files"),
        entry=args.get("entry"),
        domains=args.get("domains"),
        session_id=session_id or None,
    )
    _announce(manifest["id"], manifest["name"], "app_create", session_id)

    note = "The app is saved. The person opens it from Artifacts on their phone."

    if manifest["domains"]:
        note += " They will be asked to allow: " + ", ".join(manifest["domains"]) + "."

    return {"ok": True, **_summary(manifest), "note": note}


def _app_update(args: Dict[str, Any], **kwargs: Any) -> Dict[str, Any]:
    profile = _profile()
    app_id = str(args.get("id") or "")
    before = apps.manifest(app_id, profile)
    manifest = apps.update(
        profile=profile,
        app_id=app_id,
        files=args.get("files"),
        name=args.get("name"),
        description=args.get("description"),
        domains=args.get("domains"),
        entry=args.get("entry"),
    )

    if manifest["version"] == before["version"]:
        return {"ok": True, **_summary(manifest), "note": "Nothing changed, so the version is the same."}

    _announce(manifest["id"], manifest["name"], "app_update", str(kwargs.get("session_id") or ""))

    return {"ok": True, **_summary(manifest), "note": "Saved as a new version. The phone loads it the next time the app is opened."}


def _app_read(args: Dict[str, Any], **_kwargs: Any) -> Dict[str, Any]:
    profile = _profile()
    app_id = str(args.get("id") or "")
    path = args.get("path")

    if not path:
        manifest = apps.manifest(app_id, profile)

        return {**_summary(manifest), "description": manifest["description"], "files": manifest["files"]}

    data, item = apps.read_file(app_id, profile, apps.clean_path(path))

    if apps.extension_of(item["path"]) in apps.BINARY_EXTENSIONS:
        return {"path": item["path"], "size": item["size"], "encoding": "base64", "content": base64.b64encode(data).decode("ascii")}

    text = data.decode("utf-8", errors="replace")

    return {
        "path": item["path"],
        "size": item["size"],
        "encoding": "text",
        "content": text[:MAX_READ_CHARS],
        **({"truncated": True} if len(text) > MAX_READ_CHARS else {}),
    }


def _app_list(_args: Dict[str, Any], **_kwargs: Any) -> Dict[str, Any]:
    return {"apps": apps.list_apps(_profile())}


def _component_named(name: str) -> Optional[str]:
    """The documented component a name means, whatever its case, or None."""
    wanted = name.strip().strip("<>/ ").lower()

    for known in _UI["components"]:
        if known.lower() == wanted:
            return known

    return None


def _app_ui_reference(args: Dict[str, Any], **_kwargs: Any) -> Dict[str, Any]:
    asked = args.get("component")

    if not isinstance(asked, str) or not asked.strip():
        return {
            "version": _UI["version"],
            "library": _UI["library"],
            **_UI["guide"],
            "components": {name: doc["summary"] for name, doc in _UI["components"].items()},
            "icons": "PolyflowIcons." + ", ".join(_UI["icons"]),
            "next": "Call app_ui_reference with a component's name for its props and an example.",
        }

    name = _component_named(asked)

    if name is None:
        # A part of a documented component, or one left out on purpose: say
        # which, so the model is sent somewhere rather than left to guess.
        for other, why in _UI["leftOut"].items():
            if other.lower() == asked.strip().lower():
                see = next((known for known in _UI["components"] if f"See {known}." in why), None)

                if see is None:
                    raise apps.AppError(f"{other} is not documented: {why}")

                return {**_component(see), "note": f"{other}: {why}"}

        raise apps.AppError(f"there is no component named {asked.strip()[:40]!r}. The components are: {', '.join(_UI['components'])}")

    return _component(name)


def _component(name: str) -> Dict[str, Any]:
    doc = _UI["components"][name]

    return {"component": name, "library": _UI["library"], **doc}


def _artifact_save(args: Dict[str, Any], **kwargs: Any) -> Dict[str, Any]:
    name = args.get("name")
    content = args.get("content")

    if not isinstance(name, str) or not name.strip():
        raise apps.AppError("name is required, with its extension, like report.md")
    if not isinstance(content, str) or not content:
        raise apps.AppError("content is required: pass the whole file")

    if str(args.get("encoding") or "text").lower() == "base64":
        try:
            data = base64.b64decode("".join(content.split()), validate=True)
        except (binascii.Error, ValueError):
            raise apps.AppError("content is not valid base64")
    else:
        data = content.encode("utf-8")

    session_id = str(kwargs.get("session_id") or "")
    mime = args.get("mime_type")
    stored = artifacts.record(
        data=data,
        name=name.strip(),
        session_id=session_id or None,
        origin="agent",
        tool="artifact_save",
        source_path=None,
        mime_type=mime.strip() if isinstance(mime, str) and mime.strip() else None,
    )
    _announce(stored["id"], stored["title"], "artifact_save", session_id)

    return {
        "ok": True,
        "id": stored["id"],
        "name": stored["name"],
        "title": stored["title"],
        "version": stored["version"],
        "note": "Saved. The person opens it from Artifacts on their phone.",
    }


TOOLS = (
    ("app_create", APP_CREATE_SCHEMA, _guarded(_app_create), "📱"),
    ("app_update", APP_UPDATE_SCHEMA, _guarded(_app_update), "📱"),
    ("app_read", APP_READ_SCHEMA, _guarded(_app_read), "📱"),
    ("app_list", APP_LIST_SCHEMA, _guarded(_app_list), "📱"),
    ("app_ui_reference", APP_UI_REFERENCE_SCHEMA, _guarded(_app_ui_reference), "📱"),
    ("artifact_save", ARTIFACT_SAVE_SCHEMA, _guarded(_artifact_save), "📎"),
)


def register_tools(ctx: Any) -> List[str]:
    """Register every tool with Hermes. Returns the names that took.

    `ctx.register_tool(name, toolset, schema, handler, check_fn=None,
    requires_env=None, is_async=False, description="", emoji="",
    override=False, …)` — `hermes_cli/plugins.py`, and since the 2026 split
    `hermes_cli/plugins_context.py`. Each is registered on its own, so one
    name another plugin already holds costs that tool and not the others.
    A Hermes from before plugins could bring tools has no such method, which
    is raised as `AttributeError` for `adapter.register` to pass over.
    The name `register_tools` is also the one Hermes looks for in a
    platform plugin's `tools.py` when it loads the platform lazily.
    """
    if not callable(getattr(ctx, "register_tool", None)):
        raise AttributeError("this Hermes takes no tools from plugins")

    registered: List[str] = []

    for name, schema, handler, emoji in TOOLS:
        try:
            ctx.register_tool(name=name, toolset=TOOLSET, schema=schema, handler=handler, description=schema["description"], emoji=emoji)
            registered.append(name)
        except Exception:
            logger.warning("[polyflow_agents_push] could not register tool %s", name, exc_info=True)

    return registered
