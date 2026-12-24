#!/usr/bin/env python3
"""Read Gmail and Google Calendar, and put them in the knowledge store.

    sync.py auth      sign in once, by hand (see README.md)
    sync.py run       fetch what changed and write it to OpenViking
    sync.py status    what is stored here, without any secret

Three rules shape this file.

1. **Read-only.** It asks Google for `gmail.readonly` and `calendar.readonly`
   and nothing else, and refuses a token that carries more.
2. **No model fetches anything.** This is plain code on a timer. A model only
   ever sees the text this writes to the store.
3. **Standard library only**, so it runs as a Linux user of its own with the
   system's Python and no environment an agent could alter.

The token, the client secret and the state live in `KNOWLEDGE_SYNC_HOME`
(default `~/.config/knowledge-sync`), each mode 0600.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import fcntl
import hashlib
import html
import html.parser
import json
import os
import re
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

SCOPES = (
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/calendar.readonly",
)
# Google adds these to a grant by itself; they give no access to mail or events.
HARMLESS_SCOPES = ("openid", "https://www.googleapis.com/auth/userinfo.email", "email")

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me"
CALENDAR = "https://www.googleapis.com/calendar/v3"
# Nothing listens here. The browser fails to load it, and the address it shows
# is what gets pasted back: that keeps the sign-in working over SSH.
REDIRECT = "http://127.0.0.1:8765/"

MAIL_FILTER = "-in:spam -in:trash -in:chats -category:promotions -category:social"
MESSAGE_CHARS = 6000
THREAD_CHARS = 24000
EVENT_CHARS = 6000

Fetch = Callable[..., Tuple[int, bytes]]


# ── Files ───────────────────────────────────────────────────────────────────


def home() -> Path:
    override = os.environ.get("KNOWLEDGE_SYNC_HOME", "").strip()

    return Path(override) if override else Path.home() / ".config" / "knowledge-sync"


def read_json(path: Path, default: Any) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def write_private(path: Path, data: Any) -> None:
    """Atomically, and readable by this user alone from the first byte."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(f".{path.name}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=2, sort_keys=True)
    os.replace(tmp, path)


# ── HTTP ────────────────────────────────────────────────────────────────────


def http(method: str, url: str, *, headers: Optional[Dict[str, str]] = None, body: Optional[bytes] = None, timeout: float = 60) -> Tuple[int, bytes]:
    request = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


def call(fetch: Fetch, method: str, url: str, *, headers: Optional[Dict[str, str]] = None, body: Any = None, form: Optional[Dict[str, str]] = None, timeout: float = 60, tries: int = 4) -> Any:
    """One JSON call. Waits and tries again when the service is busy."""
    headers = dict(headers or {})
    data = None

    if form is not None:
        data = urllib.parse.urlencode(form).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    elif body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"

    for attempt in range(tries):
        try:
            status, raw = fetch(method, url, headers=headers, body=data, timeout=timeout)
        except (urllib.error.URLError, TimeoutError, ConnectionError) as error:
            status, raw = 599, str(error).encode()

        if status < 300:
            return json.loads(raw) if raw else {}

        if status in (429, 500, 502, 503, 504, 599) and attempt + 1 < tries:
            time.sleep(2 ** attempt)
            continue

        raise SyncError(f"{method} {url.split('?')[0]} answered {status}: {raw[:300].decode('utf-8', 'replace')}", status=status)

    raise SyncError(f"{method} {url} gave up")


class SyncError(RuntimeError):
    def __init__(self, message: str, *, status: int = 0) -> None:
        super().__init__(message)
        self.status = status


# ── Signing in ──────────────────────────────────────────────────────────────


def load_client() -> Dict[str, str]:
    """The OAuth client Google Cloud hands out as a JSON file ("Desktop app")."""
    path = home() / "client.json"
    data = read_json(path, None)

    if not data:
        raise SyncError(f"no OAuth client at {path} (README.md, step 1)")

    inner = data.get("installed") or data.get("web") or data

    if not inner.get("client_id") or not inner.get("client_secret"):
        raise SyncError(f"{path} has no client_id and client_secret")

    return {"client_id": inner["client_id"], "client_secret": inner["client_secret"]}


def extra_scopes(granted: str) -> List[str]:
    """Scopes on a token that this tool never asked for."""
    return sorted(s for s in granted.split() if s not in SCOPES and s not in HARMLESS_SCOPES)


def consent_url(client_id: str, state: str, verifier: str) -> str:
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()

    return AUTH_URL + "?" + urllib.parse.urlencode({
        "client_id": client_id,
        "redirect_uri": REDIRECT,
        "response_type": "code",
        "scope": " ".join(SCOPES),
        "access_type": "offline",
        "prompt": "consent",
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    })


def code_from(pasted: str, state: str) -> str:
    """The code in the address the browser ended on, checked against `state`."""
    query = urllib.parse.parse_qs(urllib.parse.urlsplit(pasted.strip()).query)

    if query.get("error"):
        raise SyncError(f"Google refused: {query['error'][0]}")
    if query.get("state", [""])[0] != state:
        raise SyncError("that address is not from this sign-in; start again")
    if not query.get("code"):
        raise SyncError("no code in that address; paste the whole address bar")

    return query["code"][0]


def save_token(answer: Dict[str, Any], previous: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    extra = extra_scopes(str(answer.get("scope") or ""))

    if extra:
        raise SyncError("the token grants more than reading mail and calendar, so it was not kept: " + ", ".join(extra))

    token = {
        "access_token": answer["access_token"],
        "expires_at": int(time.time()) + int(answer.get("expires_in") or 3600) - 60,
        "refresh_token": answer.get("refresh_token") or (previous or {}).get("refresh_token"),
        "scope": answer.get("scope") or (previous or {}).get("scope") or "",
    }

    if not token["refresh_token"]:
        raise SyncError("Google sent no refresh token; run `sync.py auth` again")

    write_private(home() / "token.json", token)

    return token


def auth(fetch: Fetch = http, ask: Callable[[str], str] = input) -> None:
    client = load_client()
    state, verifier = secrets.token_urlsafe(16), secrets.token_urlsafe(48)

    print("1. Open this address in a browser where you are signed in to Google:\n")
    print("   " + consent_url(client["client_id"], state, verifier) + "\n")
    print("2. Approve it. It asks to READ mail and calendar, and nothing else.")
    print("3. The browser then fails to open a page at 127.0.0.1. That is expected.")
    print("   Copy the whole address from its address bar and paste it here.\n")

    code = code_from(ask("Address: "), state)
    answer = call(fetch, "POST", TOKEN_URL, form={
        "code": code,
        "client_id": client["client_id"],
        "client_secret": client["client_secret"],
        "redirect_uri": REDIRECT,
        "grant_type": "authorization_code",
        "code_verifier": verifier,
    })
    save_token(answer)
    print(f"\nSigned in. The token is in {home() / 'token.json'}, readable by this user alone.")


def access_token(fetch: Fetch) -> str:
    token = read_json(home() / "token.json", None)

    if not token:
        raise SyncError("not signed in; run `sync.py auth`")

    if token.get("expires_at", 0) > time.time():
        return token["access_token"]

    client = load_client()
    answer = call(fetch, "POST", TOKEN_URL, form={
        "client_id": client["client_id"],
        "client_secret": client["client_secret"],
        "refresh_token": token["refresh_token"],
        "grant_type": "refresh_token",
    })

    return save_token(answer, token)["access_token"]


# ── Text ────────────────────────────────────────────────────────────────────


class _Text(html.parser.HTMLParser):
    BLOCKS = {"p", "div", "br", "tr", "li", "h1", "h2", "h3", "h4", "table", "blockquote"}
    SKIPPED = {"style", "script", "head", "title"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: List[str] = []
        self.skipping = 0

    def handle_starttag(self, tag: str, attrs: Any) -> None:
        if tag in self.SKIPPED:
            self.skipping += 1
        elif tag in self.BLOCKS:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in self.SKIPPED and self.skipping:
            self.skipping -= 1

    def handle_data(self, data: str) -> None:
        if not self.skipping:
            self.parts.append(data)


def html_to_text(markup: str) -> str:
    parser = _Text()
    parser.feed(markup)

    return "".join(parser.parts)


QUOTE_STARTS = re.compile(r"^(On .{5,120} wrote:|-{2,} ?Original Message ?-{2,}|From: .+\n(Sent|Date): )", re.M)


def tidy(text: str, limit: int) -> str:
    """Without the quoted reply under it, blank runs, or more than `limit`."""
    text = text.replace("\r\n", "\n").replace("\u200c", "").replace("\xa0", " ")
    cut = QUOTE_STARTS.search(text)

    if cut and cut.start() > 0:
        text = text[: cut.start()]

    lines = [line.rstrip() for line in text.split("\n") if not line.lstrip().startswith(">")]
    text = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()

    return text if len(text) <= limit else text[:limit].rstrip() + "\n[cut short]"


def _decode(data: str) -> str:
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)).decode("utf-8", "replace")


def body_of(payload: Dict[str, Any]) -> str:
    """A message's text: its plain part, or its HTML part without the tags."""
    plain: List[str] = []
    rich: List[str] = []

    def walk(part: Dict[str, Any]) -> None:
        mime = part.get("mimeType") or ""
        data = (part.get("body") or {}).get("data")

        if part.get("filename"):
            return
        if data and mime == "text/plain":
            plain.append(_decode(data))
        elif data and mime == "text/html":
            rich.append(html_to_text(_decode(data)))
        for child in part.get("parts") or []:
            walk(child)

    walk(payload)

    return "\n".join(plain) if any(p.strip() for p in plain) else "\n".join(rich)


def _header(message: Dict[str, Any], name: str) -> str:
    for header in (message.get("payload") or {}).get("headers") or []:
        if header.get("name", "").lower() == name.lower():
            return str(header.get("value") or "")

    return ""


def _when(message: Dict[str, Any]) -> dt.datetime:
    return dt.datetime.fromtimestamp(int(message.get("internalDate") or 0) / 1000, dt.timezone.utc)


def _attachments(payload: Dict[str, Any]) -> List[str]:
    names = [payload["filename"]] if payload.get("filename") else []

    for child in payload.get("parts") or []:
        names += _attachments(child)

    return names


def render_thread(thread: Dict[str, Any]) -> Tuple[str, str]:
    """`(uri, markdown)` for one Gmail thread."""
    messages = sorted(thread.get("messages") or [], key=lambda m: int(m.get("internalDate") or 0))
    first = messages[0]
    subject = _header(first, "Subject") or "(no subject)"
    people = sorted({_header(m, "From") for m in messages if _header(m, "From")})
    labels = sorted({label for m in messages for label in m.get("labelIds") or [] if not label.startswith("CATEGORY_")})
    lines = [
        f"# Email: {subject}",
        "",
        f"- Thread of {len(messages)} message{'s' if len(messages) != 1 else ''}, {_when(first):%Y-%m-%d} to {_when(messages[-1]):%Y-%m-%d}",
        f"- From: {'; '.join(people)}",
        f"- Labels: {', '.join(labels) or 'none'}",
    ]

    for message in messages:
        payload = message.get("payload") or {}
        lines += ["", f"## {_header(message, 'From') or 'Unknown'}, {_when(message):%Y-%m-%d %H:%M} UTC"]
        if _header(message, "To"):
            lines.append(f"To: {_header(message, 'To')}")
        if _header(message, "Cc"):
            lines.append(f"Cc: {_header(message, 'Cc')}")
        files = _attachments(payload)
        if files:
            lines.append(f"Attachments (not stored): {', '.join(files)}")
        lines += ["", tidy(body_of(payload), MESSAGE_CHARS) or "(no text)"]

    text = "\n".join(lines)

    if len(text) > THREAD_CHARS:
        text = text[:THREAD_CHARS].rstrip() + "\n[thread cut short]"

    return f"viking://resources/mail/{_when(first):%Y-%m}/{thread['id']}.md", text + "\n"


def _event_time(value: Dict[str, Any]) -> str:
    return str(value.get("dateTime") or value.get("date") or "")


def render_event(event: Dict[str, Any], calendar: str) -> Tuple[str, str]:
    """`(uri, markdown)` for one calendar event."""
    start, end = _event_time(event.get("start") or {}), _event_time(event.get("end") or {})
    lines = [
        f"# Calendar: {event.get('summary') or '(no title)'}",
        "",
        f"- When: {start} to {end}" + (" (all day)" if "date" in (event.get("start") or {}) else ""),
        f"- Calendar: {calendar}",
    ]

    if event.get("location"):
        lines.append(f"- Where: {event['location']}")
    if event.get("hangoutLink"):
        lines.append(f"- Call: {event['hangoutLink']}")
    if (event.get("organizer") or {}).get("email"):
        lines.append(f"- Organizer: {event['organizer'].get('displayName') or event['organizer']['email']}")

    guests = [
        f"{g.get('displayName') or g.get('email')} ({g.get('responseStatus', 'unknown')})"
        for g in event.get("attendees") or []
        if not g.get("resource")
    ]

    if guests:
        lines.append(f"- Guests: {'; '.join(guests[:40])}")
    if event.get("description"):
        lines += ["", tidy(html_to_text(event["description"]), EVENT_CHARS)]

    name = re.sub(r"[^A-Za-z0-9_-]", "_", str(event["id"]))[:120]

    return f"viking://resources/calendar/{(start or '0000-00')[:7]}/{name}.md", "\n".join(lines) + "\n"


# ── Google ──────────────────────────────────────────────────────────────────


class Google:
    def __init__(self, fetch: Fetch) -> None:
        self.fetch = fetch

    def get(self, url: str, **params: Any) -> Any:
        query = urllib.parse.urlencode({k: v for k, v in params.items() if v not in (None, "")})
        headers = {"Authorization": f"Bearer {access_token(self.fetch)}"}

        return call(self.fetch, "GET", f"{url}?{query}" if query else url, headers=headers)

    def pages(self, url: str, key: str, **params: Any) -> Iterator[Dict[str, Any]]:
        token = None

        while True:
            page = self.get(url, pageToken=token, **params)
            yield from page.get(key) or []
            token = page.get("nextPageToken")
            if not token:
                return

    def threads(self, days: int) -> Iterator[Dict[str, Any]]:
        return self.pages(f"{GMAIL}/threads", "threads", q=f"newer_than:{days}d {MAIL_FILTER}", maxResults=200)

    def thread(self, thread_id: str) -> Dict[str, Any]:
        return self.get(f"{GMAIL}/threads/{thread_id}", format="full")

    def calendars(self) -> List[Dict[str, Any]]:
        return [c for c in self.pages(f"{CALENDAR}/users/me/calendarList", "items") if c.get("selected") or c.get("primary")]

    def events(self, calendar_id: str, start: dt.datetime, end: dt.datetime) -> Iterator[Dict[str, Any]]:
        return self.pages(
            f"{CALENDAR}/calendars/{urllib.parse.quote(calendar_id, safe='')}/events", "items",
            timeMin=start.strftime("%Y-%m-%dT%H:%M:%SZ"), timeMax=end.strftime("%Y-%m-%dT%H:%M:%SZ"),
            singleEvents="true", orderBy="startTime", maxResults=250,
        )


# ── The store ───────────────────────────────────────────────────────────────


class Store:
    """OpenViking, over its HTTP API on this machine."""

    def __init__(self, fetch: Fetch, url: str, *, dry_run: bool = False) -> None:
        self.fetch = fetch
        self.url = url.rstrip("/")
        self.dry_run = dry_run
        self.headers = {
            "X-OpenViking-Account": os.environ.get("OPENVIKING_ACCOUNT", "default"),
            "X-OpenViking-User": os.environ.get("OPENVIKING_USER", "default"),
        }
        key = os.environ.get("OPENVIKING_API_KEY", "").strip()
        if key:
            self.headers = {"Authorization": f"Bearer {key}"}

    def write(self, uri: str, content: str, *, known: bool) -> None:
        if self.dry_run:
            return

        # A file this run did not know of may still be there from one that
        # was stopped before it saved its state, and the reverse.
        for mode in (("replace", "create") if known else ("create", "replace")):
            try:
                call(self.fetch, "POST", f"{self.url}/api/v1/content/write", headers=self.headers,
                     body={"uri": uri, "content": content, "mode": mode, "wait": True}, timeout=600, tries=2)
                return
            except SyncError as error:
                if error.status not in (404, 409):
                    raise
                last = error

        raise last

    def remove(self, uri: str) -> None:
        if self.dry_run:
            return

        try:
            call(self.fetch, "DELETE", f"{self.url}/api/v1/fs?uri={urllib.parse.quote(uri, safe='')}", headers=self.headers, tries=2)
        except SyncError as error:
            if error.status != 404:
                raise


# ── A run ───────────────────────────────────────────────────────────────────


def sync_mail(google: Google, store: Store, state: Dict[str, Any], *, days: int, budget: int, log: Callable[[str], None]) -> int:
    """Threads that are new or have a new message. Returns how many were written."""
    known = state.setdefault("threads", {})
    # After the first full pass, a short look back catches anything new: a
    # reply moves its thread into the window whatever its age.
    window = days if not state.get("mail_caught_up") else min(days, 3)
    written = pending = 0

    for listed in google.threads(window):
        if known.get(listed["id"], {}).get("history") == str(listed.get("historyId")):
            continue
        if written >= budget:
            pending += 1
            continue

        uri, text = render_thread(google.thread(listed["id"]))
        before = known.get(listed["id"])
        if before and before["uri"] != uri:
            store.remove(before["uri"])
        store.write(uri, text, known=bool(before))
        known[listed["id"]] = {"history": str(listed.get("historyId")), "uri": uri}
        written += 1

    if not pending:
        state["mail_caught_up"] = True

    log(f"mail: {written} written, {pending} left for the next run, {len(known)} known")

    return written


def sync_calendar(google: Google, store: Store, state: Dict[str, Any], *, back: int, ahead: int, budget: int, now: dt.datetime, log: Callable[[str], None]) -> int:
    """Events in the window, and the removal of those that have gone from it."""
    known = state.setdefault("events", {})
    start, end = now - dt.timedelta(days=back), now + dt.timedelta(days=ahead)
    seen = set()
    written = pending = 0

    for calendar in google.calendars():
        name = str(calendar.get("summaryOverride") or calendar.get("summary") or calendar["id"])

        for event in google.events(calendar["id"], start, end):
            if event.get("status") == "cancelled":
                continue

            key = f"{calendar['id']}/{event['id']}"
            seen.add(key)

            if known.get(key, {}).get("updated") == event.get("updated"):
                continue
            if written >= budget:
                pending += 1
                continue

            uri, text = render_event(event, name)
            before = known.get(key)
            if before and before["uri"] != uri:
                store.remove(before["uri"])
            store.write(uri, text, known=bool(before))
            known[key] = {"updated": event.get("updated"), "uri": uri, "start": _event_time(event.get("start") or {})}
            written += 1

    removed = 0

    # Cancelled or moved out of the window. Events that have simply aged past
    # it stay: what happened last spring is still worth finding.
    for key in [k for k, v in known.items() if k not in seen and v.get("start", "") >= start.strftime("%Y-%m-%d")]:
        store.remove(known.pop(key)["uri"])
        removed += 1

    log(f"calendar: {written} written, {removed} removed, {pending} left for the next run, {len(known)} known")

    return written


def run(args: argparse.Namespace, fetch: Fetch = http, log: Callable[[str], None] = print) -> int:
    home().mkdir(parents=True, exist_ok=True, mode=0o700)

    with open(home() / "run.lock", "a+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log("another run is still going; leaving it to finish")
            return 0

        state_path = home() / "state.json"
        state = read_json(state_path, {})
        google = Google(fetch)
        store = Store(fetch, args.store, dry_run=args.dry_run)
        now = dt.datetime.now(dt.timezone.utc)

        try:
            done = sync_calendar(google, store, state, back=args.calendar_back, ahead=args.calendar_ahead, budget=args.max, now=now, log=log)
            sync_mail(google, store, state, days=args.days, budget=max(0, args.max - done), log=log)
        finally:
            # What was written is remembered even when a later item fails.
            if not args.dry_run:
                state["last_run"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
                write_private(state_path, state)

    return 0


def status(log: Callable[[str], None] = print) -> int:
    token = read_json(home() / "token.json", None)
    state = read_json(home() / "state.json", {})
    log(f"home:      {home()}")
    log(f"client:    {'present' if (home() / 'client.json').exists() else 'missing'}")
    log(f"signed in: {'yes, for ' + ', '.join(s.rsplit('/', 1)[-1] for s in token.get('scope', '').split()) if token else 'no'}")
    log(f"last run:  {state.get('last_run', 'never')}")
    log(f"stored:    {len(state.get('threads', {}))} mail threads, {len(state.get('events', {}))} events")
    log(f"first mail pass finished: {'yes' if state.get('mail_caught_up') else 'no'}")

    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Gmail and Google Calendar into the knowledge store, read-only.")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("auth", help="sign in to Google once, by hand")
    sub.add_parser("status", help="what is here, without any secret")
    p_run = sub.add_parser("run", help="fetch what changed and store it")
    p_run.add_argument("--days", type=int, default=90, help="how far back the first mail pass goes (default 90)")
    p_run.add_argument("--calendar-back", type=int, default=30, help="days of past events (default 30)")
    p_run.add_argument("--calendar-ahead", type=int, default=90, help="days of coming events (default 90)")
    p_run.add_argument("--max", type=int, default=100, help="most documents written in one run (default 100); the rest wait for the next")
    p_run.add_argument("--store", default=os.environ.get("OPENVIKING_ENDPOINT", "http://127.0.0.1:1933"), help="OpenViking's address")
    p_run.add_argument("--dry-run", action="store_true", help="fetch and render, write nothing")
    args = parser.parse_args(argv)

    try:
        if args.command == "auth":
            auth()
            return 0
        if args.command == "status":
            return status()
        return run(args)
    except SyncError as error:
        print(f"knowledge-sync: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
