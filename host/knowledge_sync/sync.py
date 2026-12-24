#!/usr/bin/env python3
"""Read mail and calendars, and put them in the knowledge store.

    sync.py connect-mail        say which mailbox, once, by hand (see README.md)
    sync.py connect-calendar    add a calendar, once, by hand
    sync.py disconnect mail|calendars
    sync.py run                 fetch what changed and write it to OpenViking
    sync.py status              what is stored here, without any secret

Mail is read over IMAP and calendars over CalDAV or a private iCalendar
address: the protocols every provider speaks, with a password the provider
makes for one app. There is no sign-in through a browser and no account with
anyone to set up first.

Four rules shape this file.

1. **It only reads.** A mailbox is opened read-only and messages are fetched
   without marking them seen; a calendar is asked for its events and nothing is
   sent to it. The app password itself could do more, so this rule is kept by
   the code below and nowhere else: `Mailbox` has no method that writes.
2. **No model fetches anything.** This is plain code on a timer. A model only
   ever sees the text this writes to the store.
3. **The password never leaves this folder.** It is typed by a person into
   `connect-mail`, kept in `account.json`, and sent only to the server it
   belongs to, over TLS.
4. **Standard library only**, so it runs as a Linux user of its own with the
   system's Python and no environment an agent could alter.

The account, and the state, live in `KNOWLEDGE_SYNC_HOME` (default
`~/.config/knowledge-sync`), each mode 0600.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import email
import email.header
import email.message
import email.policy
import email.utils
import fcntl
import getpass
import hashlib
import html
import html.parser
import imaplib
import json
import os
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, Iterator, List, Optional, Tuple

MESSAGE_CHARS = 6000
THREAD_CHARS = 24000
EVENT_CHARS = 6000
# A message bigger than this is all attachment: its headers are read, not its body.
MESSAGE_BYTES = 10 * 1024 * 1024
OCCURRENCES = 20

# Where a provider's servers are, by the part of the address after the @.
# `caldav` is missing where the provider's calendar wants a browser sign-in:
# there, the calendar's private iCalendar address does the same job.
PROVIDERS: Dict[str, Dict[str, Any]] = {
    "gmail.com": {"imap": "imap.gmail.com"},
    "googlemail.com": {"imap": "imap.gmail.com"},
    "icloud.com": {"imap": "imap.mail.me.com", "caldav": "https://caldav.icloud.com"},
    "me.com": {"imap": "imap.mail.me.com", "caldav": "https://caldav.icloud.com"},
    "mac.com": {"imap": "imap.mail.me.com", "caldav": "https://caldav.icloud.com"},
    "fastmail.com": {"imap": "imap.fastmail.com", "caldav": "https://caldav.fastmail.com/dav/"},
    "yahoo.com": {"imap": "imap.mail.yahoo.com", "caldav": "https://caldav.calendar.yahoo.com"},
    "aol.com": {"imap": "imap.aol.com"},
}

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


def account() -> Dict[str, Any]:
    return read_json(home() / "account.json", {})


def public(url: str) -> str:
    """An address fit for a log: a private calendar address is itself a secret."""
    parts = urllib.parse.urlsplit(url)

    return f"{parts.scheme}://{parts.hostname or ''}/…"


def is_local(host: str) -> bool:
    return host in ("localhost", "127.0.0.1", "::1") or os.environ.get("KNOWLEDGE_SYNC_ALLOW_PLAINTEXT") == "1"


class SyncError(RuntimeError):
    def __init__(self, message: str, *, status: int = 0) -> None:
        super().__init__(message)
        self.status = status


# ── HTTP ────────────────────────────────────────────────────────────────────


def http(method: str, url: str, *, headers: Optional[Dict[str, str]] = None, body: Optional[bytes] = None, timeout: float = 60) -> Tuple[int, bytes]:
    request = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        # Only GET is redirected by itself. For the rest, the new address is
        # handed back in place of a body, for the caller to follow.
        if error.code in (301, 302, 307, 308) and error.headers.get("Location"):
            return error.code, urllib.parse.urljoin(url, error.headers["Location"]).encode()
        return error.code, error.read()


def call(fetch: Fetch, method: str, url: str, *, headers: Optional[Dict[str, str]] = None, body: Any = None, raw: Optional[bytes] = None, timeout: float = 60, tries: int = 4, parse: bool = True) -> Any:
    """One call: JSON both ways, or `raw` bytes out and bytes back with
    `parse=False`. Waits and tries again when the service is busy."""
    headers = dict(headers or {})
    data = raw

    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"

    for attempt in range(tries):
        try:
            status, answer = fetch(method, url, headers=headers, body=data, timeout=timeout)
        except (urllib.error.URLError, TimeoutError, ConnectionError) as error:
            status, answer = 599, str(error).encode()

        if status in (301, 302, 307, 308) and attempt + 1 < tries and answer.startswith(b"http"):
            url = answer.decode()
            continue
        if status < 300:
            if not parse:
                return answer
            return json.loads(answer) if answer else {}

        if status in (429, 500, 502, 503, 504, 599) and attempt + 1 < tries:
            time.sleep(2 ** attempt)
            continue

        raise SyncError(f"{method} {public(url)} answered {status}: {answer[:200].decode('utf-8', 'replace')}", status=status)

    raise SyncError(f"{method} {public(url)} gave up")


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


# ── Mail ────────────────────────────────────────────────────────────────────


class Mailbox:
    """One IMAP account, and only the commands that read it.

    Everything this tool does to a mailbox goes through here, and there is no
    method here that changes one: folders are opened with EXAMINE, never
    SELECT, and bodies are fetched with BODY.PEEK, which leaves them unread.
    """

    def __init__(self, settings: Dict[str, Any], connect: Optional[Callable[..., Any]] = None) -> None:
        host, port = settings["host"], int(settings.get("port") or 993)

        if settings.get("tls", True):
            self.imap = (connect or imaplib.IMAP4_SSL)(host, port, ssl_context=ssl.create_default_context(), timeout=60)
        elif is_local(host):
            self.imap = (connect or imaplib.IMAP4)(host, port, timeout=60)
        else:
            raise SyncError("mail without TLS is only for a server on this machine")

        try:
            self.imap.login(settings["user"], settings["password"])
        except imaplib.IMAP4.error as error:
            raise SyncError(f"the mail server refused the sign-in: {_imap_text(error)}") from None

    def _ok(self, answer: Tuple[str, List[Any]], what: str) -> List[Any]:
        status, data = answer

        if status != "OK":
            raise SyncError(f"mail: {what} failed: {_imap_text(data)}")

        return data

    def folders(self) -> List[Tuple[str, List[str]]]:
        """`(name, flags)` for every folder."""
        found = []

        for line in self._ok(self.imap.list(), "listing folders"):
            match = re.match(rb'\((?P<flags>[^)]*)\) (?:"[^"]*"|NIL) (?P<name>.+)$', line or b"")
            if match:
                name = match["name"].decode("utf-8", "replace").strip()
                found.append((name[1:-1].replace('\\"', '"') if name.startswith('"') else name, match["flags"].decode().split()))

        return found

    def open(self, folder: str) -> int:
        """Open a folder for reading. Returns its UIDVALIDITY: when that
        changes, every number this tool remembered for the folder is void."""
        self._ok(self.imap.select('"' + folder.replace('"', '\\"') + '"', readonly=True), f"opening {folder}")
        answer = self.imap.response("UIDVALIDITY")[1]

        return int(answer[0]) if answer and answer[0] else 0

    def since(self, day: dt.date) -> List[int]:
        return self._uids(self.imap.uid("SEARCH", None, "SINCE", day.strftime("%d-%b-%Y")))

    def after(self, uid: int) -> List[int]:
        # "n:*" always includes the newest message, even when it is older than n.
        return [u for u in self._uids(self.imap.uid("SEARCH", None, "UID", f"{uid + 1}:*")) if u > uid]

    def _uids(self, answer: Tuple[str, List[Any]]) -> List[int]:
        data = self._ok(answer, "searching")

        return sorted(int(u) for u in (data[0] or b"").split())

    def message(self, uid: int) -> Optional[bytes]:
        """A whole message, or its headers alone when it is very large."""
        size = self._ok(self.imap.uid("FETCH", str(uid), "(RFC822.SIZE)"), "sizing a message")
        match = re.search(rb"RFC822\.SIZE (\d+)", b" ".join(p if isinstance(p, bytes) else p[0] for p in size if p))
        part = "BODY.PEEK[]" if not match or int(match[1]) <= MESSAGE_BYTES else "BODY.PEEK[HEADER]"

        for piece in self._ok(self.imap.uid("FETCH", str(uid), f"({part})"), "fetching a message"):
            if isinstance(piece, tuple) and len(piece) > 1:
                return piece[1]

        return None

    def close(self) -> None:
        try:
            self.imap.logout()
        except Exception:
            pass


def _imap_text(value: Any) -> str:
    if isinstance(value, (list, tuple)) and value:
        value = value[0]
    if isinstance(value, bytes):
        value = value.decode("utf-8", "replace")

    return str(value)[:200]


def default_folders(folders: List[Tuple[str, List[str]]]) -> List[str]:
    """The inbox and what was sent: both sides of every conversation, and none
    of the spam, the bin or the drafts."""
    sent = [name for name, flags in folders if "\\Sent" in flags]

    if not sent:
        sent = [name for name, _ in folders if name.lower() in ("sent", "sent items", "sent messages", "sent mail", "inbox.sent")]

    return ["INBOX"] + sent[:1]


def _text(value: Any) -> str:
    """A header as readable text, whatever it was encoded in."""
    if value is None:
        return ""
    try:
        return str(email.header.make_header(email.header.decode_header(str(value)))).strip()
    except Exception:
        return str(value).strip()


def _ids(value: Any) -> List[str]:
    return re.findall(r"<[^<>\s]+>", str(value or ""))


def parse_message(raw: bytes) -> Dict[str, Any]:
    """What a thread needs of one message."""
    parsed = email.message_from_bytes(raw, policy=email.policy.compat32)
    plain: List[str] = []
    rich: List[str] = []
    files: List[str] = []

    for part in parsed.walk():
        if part.is_multipart():
            continue
        name = part.get_filename()
        if name or part.get_content_disposition() == "attachment":
            files.append(_text(name) or "unnamed")
            continue
        kind = part.get_content_type()
        if kind not in ("text/plain", "text/html"):
            continue
        data = part.get_payload(decode=True) or b""
        try:
            body = data.decode(part.get_content_charset() or "utf-8", "replace")
        except LookupError:
            body = data.decode("utf-8", "replace")
        (plain if kind == "text/plain" else rich).append(body if kind == "text/plain" else html_to_text(body))

    try:
        when = email.utils.parsedate_to_datetime(parsed.get("Date", ""))
        when = (when if when.tzinfo else when.replace(tzinfo=dt.timezone.utc)).astimezone(dt.timezone.utc)
    except (TypeError, ValueError):
        when = dt.datetime.fromtimestamp(0, dt.timezone.utc)

    own = (_ids(parsed.get("Message-ID")) or [""])[0]
    # The first id in References is the message the conversation began with.
    root = (_ids(parsed.get("References")) or _ids(parsed.get("In-Reply-To")) or [own])[0]

    return {
        "id": own or "<" + hashlib.sha1(raw[:4000]).hexdigest() + "@no-id>",
        "root": root or own,
        "subject": _text(parsed.get("Subject")),
        "from": _text(parsed.get("From")),
        "to": _text(parsed.get("To")),
        "cc": _text(parsed.get("Cc")),
        "when": when,
        "text": "\n".join(plain) if any(p.strip() for p in plain) else "\n".join(rich),
        "files": files,
        # Newsletters, receipts from shops, notifications: sent to a list, not written to a person.
        "bulk": bool(parsed.get("List-Unsubscribe") or parsed.get("List-Id")
                     or str(parsed.get("Precedence", "")).strip().lower() in ("bulk", "junk", "list")),
    }


def thread_key(root: str) -> str:
    return hashlib.sha1(root.encode("utf-8", "replace")).hexdigest()[:20]


def render_thread(key: str, messages: List[Dict[str, Any]]) -> Tuple[str, str]:
    """`(uri, markdown)` for one conversation."""
    messages = sorted(messages, key=lambda m: m["when"])
    first = messages[0]
    subject = first["subject"] or "(no subject)"
    people = sorted({m["from"] for m in messages if m["from"]})
    lines = [
        f"# Email: {subject}",
        "",
        f"- Thread of {len(messages)} message{'s' if len(messages) != 1 else ''}, {first['when']:%Y-%m-%d} to {messages[-1]['when']:%Y-%m-%d}",
        f"- From: {'; '.join(people)}",
    ]

    for message in messages:
        lines += ["", f"## {message['from'] or 'Unknown'}, {message['when']:%Y-%m-%d %H:%M} UTC"]
        if message["to"]:
            lines.append(f"To: {message['to']}")
        if message["cc"]:
            lines.append(f"Cc: {message['cc']}")
        if message["files"]:
            lines.append(f"Attachments (not stored): {', '.join(message['files'])}")
        lines += ["", tidy(message["text"], MESSAGE_CHARS) or "(no text)"]

    text = "\n".join(lines)

    if len(text) > THREAD_CHARS:
        text = text[:THREAD_CHARS].rstrip() + "\n[thread cut short]"

    return f"viking://resources/mail/{first['when']:%Y-%m}/{key}.md", text + "\n"


# ── Calendars ───────────────────────────────────────────────────────────────


def parse_ics(text: str) -> List[Dict[str, List[Tuple[Dict[str, str], str]]]]:
    """The events in an iCalendar file, each a map of property name to
    `(parameters, value)` pairs."""
    lines: List[str] = []

    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if line[:1] in (" ", "\t") and lines:
            lines[-1] += line[1:]
        elif line:
            lines.append(line)

    events: List[Dict[str, List[Tuple[Dict[str, str], str]]]] = []
    current: Optional[Dict[str, List[Tuple[Dict[str, str], str]]]] = None
    depth = 0

    for line in lines:
        head, _, value = line.partition(":")
        # A quoted parameter may hold a colon of its own.
        while head.count('"') % 2 and value:
            more, _, value = value.partition(":")
            head += ":" + more
        name, *raw_params = head.split(";")
        name = name.upper()

        if name == "BEGIN":
            if value.upper() == "VEVENT" and current is None:
                current, depth = {}, 0
            elif current is not None:
                depth += 1
        elif name == "END":
            if current is not None and depth:
                depth -= 1
            elif current is not None and value.upper() == "VEVENT":
                events.append(current)
                current = None
        elif current is not None and not depth:
            params = {}
            for raw in raw_params:
                key, _, param = raw.partition("=")
                params[key.upper()] = param.strip('"')
            current.setdefault(name, []).append((params, value))

    return events


def _unescape(value: str) -> str:
    return re.sub(r"\\([nN,;\\])", lambda m: "\n" if m[1] in "nN" else m[1], value)


def _first(event: Dict[str, Any], name: str) -> Tuple[Dict[str, str], str]:
    return (event.get(name) or [({}, "")])[0]


def parse_when(params: Dict[str, str], value: str) -> Optional[Tuple[dt.datetime, bool, str]]:
    """`(time as written, all day?, zone as written)`. Times are kept as the
    calendar wrote them and labelled with their zone, not converted."""
    value = value.strip()

    try:
        if len(value) == 8:
            return dt.datetime.strptime(value, "%Y%m%d"), True, ""
        zone = "UTC" if value.endswith("Z") else params.get("TZID", "")

        return dt.datetime.strptime(value.rstrip("Z"), "%Y%m%dT%H%M%S"), False, zone
    except ValueError:
        return None


def _show(when: dt.datetime, all_day: bool, zone: str) -> str:
    if all_day:
        return f"{when:%A %Y-%m-%d}"

    return f"{when:%A %Y-%m-%d %H:%M}" + (f" ({zone})" if zone else "")


DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
DAY_NAMES = dict(zip(DAYS, ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]))


def _nth_weekday(year: int, month: int, weekday: int, nth: int) -> Optional[dt.date]:
    """The `nth` (1 is first, -1 is last) `weekday` of a month."""
    days = [d for d in (dt.date(year, month, 1) + dt.timedelta(days=i) for i in range(31)) if d.month == month and d.weekday() == weekday]

    try:
        return days[nth - 1] if nth > 0 else days[nth]
    except IndexError:
        return None


def expand(start: dt.datetime, rule: str, first: dt.datetime, last: dt.datetime, skipped: Iterable[dt.datetime] = ()) -> Optional[List[dt.datetime]]:
    """When a repeating event falls between `first` and `last`. None for a
    rule this does not understand, which is then shown as it was written."""
    parts = dict(p.split("=", 1) for p in rule.upper().split(";") if "=" in p)
    freq, interval = parts.pop("FREQ", ""), int(parts.pop("INTERVAL", "1") or 1)
    count = int(parts.pop("COUNT", "0") or 0)
    until_raw = parts.pop("UNTIL", "")
    by_day = [d for d in parts.pop("BYDAY", "").split(",") if d]
    by_month_day = [int(d) for d in parts.pop("BYMONTHDAY", "").split(",") if d]
    parts.pop("WKST", None)

    if parts or freq not in ("DAILY", "WEEKLY", "MONTHLY", "YEARLY") or interval < 1:
        return None

    until = parse_when({}, until_raw)
    stop = min(last, until[0] + (dt.timedelta(days=1) if until[1] else dt.timedelta())) if until else last
    skip = {s.replace(tzinfo=None) for s in skipped}
    clock = start.time()

    def candidates() -> Iterator[dt.datetime]:
        if freq == "DAILY":
            if any(len(d) > 2 for d in by_day) or by_month_day:
                return
            step = 0
            while True:
                day = start + dt.timedelta(days=step * interval)
                if not by_day or DAYS[day.weekday()] in by_day:
                    yield day
                step += 1
        elif freq == "WEEKLY":
            if any(len(d) > 2 for d in by_day) or by_month_day:
                return
            wanted = sorted(DAYS.index(d) for d in by_day) if by_day else [start.weekday()]
            monday = start.date() - dt.timedelta(days=start.weekday())
            step = 0
            while True:
                for weekday in wanted:
                    yield dt.datetime.combine(monday + dt.timedelta(weeks=step * interval, days=weekday), clock)
                step += 1
        elif freq == "MONTHLY":
            step = 0
            while True:
                months = start.year * 12 + start.month - 1 + step * interval
                year, month = divmod(months, 12)
                days: List[Optional[dt.date]] = []
                if by_day:
                    for token in by_day:
                        match = re.fullmatch(r"([+-]?\d)([A-Z]{2})", token)
                        if not match or match[2] not in DAYS:
                            return
                        days.append(_nth_weekday(year, month + 1, DAYS.index(match[2]), int(match[1])))
                else:
                    for number in by_month_day or [start.day]:
                        try:
                            days.append(dt.date(year, month + 1, number))
                        except ValueError:
                            pass
                for day in sorted(d for d in days if d):
                    yield dt.datetime.combine(day, clock)
                step += 1
        else:
            if by_day or by_month_day:
                return
            step = 0
            while True:
                try:
                    yield start.replace(year=start.year + step * interval)
                except ValueError:
                    pass
                step += 1

    found: List[dt.datetime] = []
    made = 0
    understood = False

    for tries, when in enumerate(candidates()):
        understood = True
        if tries > 20000 or when > stop:
            break
        if when < start:
            continue
        made += 1
        if count and made > count:
            break
        if when >= first and when not in skip:
            found.append(when)

    return found if understood else None


def _repeats(rule: str) -> str:
    """A rule in words, as far as that is simple; otherwise as written."""
    parts = dict(p.split("=", 1) for p in rule.upper().split(";") if "=" in p)
    every = {"DAILY": "day", "WEEKLY": "week", "MONTHLY": "month", "YEARLY": "year"}.get(parts.get("FREQ", ""))

    if not every:
        return rule

    interval = int(parts.get("INTERVAL", "1") or 1)
    words = f"every {every}" if interval == 1 else f"every {interval} {every}s"
    days = [DAY_NAMES[d] for d in parts.get("BYDAY", "").split(",") if d in DAY_NAMES]

    if days:
        words += " on " + ", ".join(days)
    if parts.get("UNTIL"):
        until = parse_when({}, parts["UNTIL"])
        words += f", until {until[0]:%Y-%m-%d}" if until else ""
    if parts.get("COUNT"):
        words += f", {parts['COUNT']} times"

    return words


def render_event(event: Dict[str, Any], calendar: str, first: dt.datetime, last: dt.datetime, coming: Optional[dt.datetime] = None) -> Optional[Tuple[str, str, str]]:
    """`(uri, markdown, start)` for one event, or None when it has no place
    between `first` and `last`. A repeating event is listed from `coming` on."""
    begins = parse_when(*_first(event, "DTSTART"))

    if not begins or not _first(event, "UID")[1]:
        return None

    start, all_day, zone = begins
    ends = parse_when(*_first(event, "DTEND"))
    rule = _first(event, "RRULE")[1]
    title = _unescape(_first(event, "SUMMARY")[1]) or "(no title)"
    lines = [f"# Calendar: {title}", ""]
    name = re.sub(r"[^A-Za-z0-9_-]", "_", _first(event, "UID")[1])[:120]

    if rule:
        skipped = [w[0] for params, value in event.get("EXDATE", []) for w in [parse_when(params, v) for v in value.split(",")] if w]
        times = expand(start, rule, coming or first, last, skipped)
        if times is not None and not times:
            return None
        length = f", for {_length(ends[0] - start)}" if ends and not all_day and ends[0] > start else ""
        lines.append(f"- Repeats: {_repeats(rule)}, {'all day' if all_day else f'at {start:%H:%M}' + (f' ({zone})' if zone else '')}{length}")
        lines.append(f"- First held: {_show(start, all_day, zone)}")
        if times is None:
            lines.append(f"- Rule as written: {rule}")
        else:
            lines.append(f"- Next {len(times[:OCCURRENCES])} time{'s' if len(times[:OCCURRENCES]) != 1 else ''}: " + "; ".join(_show(t, all_day, zone) for t in times[:OCCURRENCES]))
        uri = f"viking://resources/calendar/repeating/{name}.md"
    else:
        finish = ends[0] if ends else start
        if finish < first or start > last:
            return None
        if all_day:
            # An all-day event ends on the morning after its last day.
            last_day = finish - dt.timedelta(days=1) if ends and finish > start else start
            lines.append(f"- When: {_show(start, True, '')}" + (f" to {_show(last_day, True, '')}" if last_day > start else "") + " (all day)")
        else:
            lines.append(f"- When: {_show(start, False, zone)}" + (f" to {finish:%H:%M}" if finish.date() == start.date() and ends else f" to {_show(finish, False, zone)}" if ends else ""))
        uri = f"viking://resources/calendar/{start:%Y-%m}/{name}.md"

    lines.append(f"- Calendar: {calendar}")

    if _first(event, "LOCATION")[1]:
        lines.append(f"- Where: {_unescape(_first(event, 'LOCATION')[1])}")
    if _first(event, "STATUS")[1].upper() == "TENTATIVE":
        lines.append("- Tentative")

    organizer = _first(event, "ORGANIZER")
    if organizer[1]:
        lines.append(f"- Organizer: {organizer[0].get('CN') or organizer[1].split(':', 1)[-1]}")

    guests = [
        f"{params.get('CN') or value.split(':', 1)[-1]} ({params.get('PARTSTAT', 'unknown').lower().replace('needs-action', 'no answer')})"
        for params, value in event.get("ATTENDEE", [])
        if params.get("CUTYPE", "").upper() not in ("RESOURCE", "ROOM")
    ]
    if guests:
        lines.append(f"- Guests: {'; '.join(guests[:40])}")

    description = _unescape(_first(event, "DESCRIPTION")[1])
    if description.strip():
        lines += ["", tidy(html_to_text(description) if "<" in description and ">" in description else description, EVENT_CHARS)]

    return uri, "\n".join(lines) + "\n", f"{start:%Y-%m-%d}"


# ── The agenda ──────────────────────────────────────────────────────────────
#
# The store is searched by meaning, which is the wrong way to ask "what is on
# Thursday": a search returns the events that sound most like the question,
# not the ones on that day, and a repeating event is one document however
# often it is held. So beside the documents, each run writes every time every
# event is held in the window as plain rows, for the agent's calendar tool to
# pick from by date (`polyflow_agents_push/agenda.py`).

# No calendar holds one event this often in four months; a rule that does is
# cut here and not allowed to fill the file.
AGENDA_TIMES = 400


def agenda_path() -> Optional[Path]:
    """Where the agenda is written, or None where nothing reads one."""
    value = os.environ.get("KNOWLEDGE_SYNC_AGENDA", "").strip()

    return Path(value) if value else None


def _agenda_row(event: Dict[str, Any], calendar: str, start: dt.datetime, finish: Optional[dt.datetime], all_day: bool, zone: str) -> Dict[str, Any]:
    row: Dict[str, Any] = {"date": f"{start:%Y-%m-%d}", "title": _unescape(_first(event, "SUMMARY")[1]) or "(no title)", "calendar": calendar}

    if all_day:
        row["allDay"] = True
        # An all-day event ends on the morning after its last day.
        last_day = finish - dt.timedelta(days=1) if finish and finish > start else start
        if last_day > start:
            row["endDate"] = f"{last_day:%Y-%m-%d}"
    else:
        row["start"] = f"{start:%H:%M}"
        if finish and finish > start:
            row["end"] = f"{finish:%H:%M}"
            if finish.date() != start.date():
                row["endDate"] = f"{finish:%Y-%m-%d}"
        if zone:
            row["zone"] = zone

    if _first(event, "LOCATION")[1]:
        row["where"] = tidy(_unescape(_first(event, "LOCATION")[1]), 200)
    if _first(event, "STATUS")[1].upper() == "TENTATIVE":
        row["tentative"] = True

    return row


def agenda_rows(events: List[Dict[str, Any]], calendar: str, first: dt.datetime, last: dt.datetime) -> Tuple[List[Dict[str, Any]], List[Dict[str, str]]]:
    """`(rows, unread)`: every time each event is held between `first` and
    `last`, and the repeating events whose rule could not be worked out."""
    rows: List[Dict[str, Any]] = []
    unread: List[Dict[str, str]] = []
    # One time of a repeating event, moved or cancelled: it is held when the
    # change says, and not when the rule would have had it.
    changed: Dict[str, set] = {}

    for event in events:
        moved = parse_when(*_first(event, "RECURRENCE-ID"))
        if moved:
            changed.setdefault(_first(event, "UID")[1], set()).add(moved[0])

    for event in events:
        begins = parse_when(*_first(event, "DTSTART"))

        if not begins or _first(event, "STATUS")[1].upper() == "CANCELLED":
            continue

        start, all_day, zone = begins
        ends = parse_when(*_first(event, "DTEND"))
        span = ends[0] - start if ends and ends[0] > start else None
        rule = "" if event.get("RECURRENCE-ID") else _first(event, "RRULE")[1]

        if not rule:
            finish = start + span if span else start
            if finish >= first and start <= last:
                rows.append(_agenda_row(event, calendar, start, start + span if span else None, all_day, zone))
            continue

        skipped = [w[0] for params, value in event.get("EXDATE", []) for w in [parse_when(params, v) for v in value.split(",")] if w]
        times = expand(start, rule, first, last, skipped)

        if times is None:
            unread.append({"title": _unescape(_first(event, "SUMMARY")[1]) or "(no title)", "calendar": calendar, "rule": rule[:200]})
            continue

        gone = changed.get(_first(event, "UID")[1], set())
        for when in times[:AGENDA_TIMES]:
            if when not in gone:
                rows.append(_agenda_row(event, calendar, when, when + span if span else None, all_day, zone))

    return rows, unread


def write_agenda(path: Path, rows: List[Dict[str, Any]], unread: List[Dict[str, str]], first: dt.datetime, last: dt.datetime, now: dt.datetime) -> None:
    """Whole, or not at all: the tool never reads half a file. Readable by the
    agent, which runs as another user; it holds what the store already does."""
    rows = sorted(rows, key=lambda row: (row["date"], row.get("start", ""), row["title"]))
    body = {"version": 1, "written": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "from": f"{first:%Y-%m-%d}", "to": f"{last:%Y-%m-%d}", "events": rows, "unread": unread}
    path.parent.mkdir(parents=True, exist_ok=True)
    scratch = path.with_name(path.name + ".part")
    scratch.write_text(json.dumps(body, ensure_ascii=False))
    os.chmod(scratch, 0o644)
    os.replace(scratch, path)


def _length(span: dt.timedelta) -> str:
    minutes = int(span.total_seconds() // 60)
    hours, minutes = divmod(minutes, 60)

    return " ".join(p for p in (f"{hours} h" if hours else "", f"{minutes} min" if minutes else "") if p) or "0 min"


DAV = {"d": "DAV:", "c": "urn:ietf:params:xml:ns:caldav"}


class Calendars:
    """Calendars, read: a private iCalendar address, or a CalDAV account. The
    only requests made are GET, PROPFIND and REPORT, none of which changes
    anything on the server."""

    def __init__(self, fetch: Fetch) -> None:
        self.fetch = fetch

    def read(self, source: Dict[str, Any], first: dt.datetime, last: dt.datetime) -> Iterator[Tuple[str, str]]:
        """`(calendar name, iCalendar text)` for each calendar of a source."""
        url = source["url"]
        parts = urllib.parse.urlsplit(url)

        if parts.scheme != "https" and not is_local(parts.hostname or ""):
            raise SyncError("a calendar is only read over https")

        if source.get("kind") == "ics":
            text = call(self.fetch, "GET", url, parse=False, timeout=120).decode("utf-8", "replace")
            name = re.search(r"^X-WR-CALNAME:(.+)$", text, re.M)
            yield source.get("name") or (_unescape(name[1].strip()) if name else parts.hostname or "calendar"), text
            return

        headers = {"Authorization": "Basic " + base64.b64encode(f"{source['user']}:{source['password']}".encode()).decode()}

        for href, name in self._calendars(url, headers):
            report = (
                '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data/></d:prop>'
                '<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">'
                f'<c:time-range start="{first:%Y%m%dT%H%M%SZ}" end="{last:%Y%m%dT%H%M%SZ}"/>'
                "</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>"
            )
            answer = self._dav("REPORT", href, report, "1", headers)
            texts = [node.text for node in answer.iter("{%s}calendar-data" % DAV["c"]) if node.text]
            yield source.get("name") or name, "\n".join(texts)

    def _dav(self, method: str, url: str, body: str, depth: str, headers: Dict[str, str]) -> ET.Element:
        raw = call(self.fetch, method, url, raw=body.encode(), parse=False, timeout=120,
                   headers={**headers, "Depth": depth, "Content-Type": "application/xml; charset=utf-8"})
        try:
            return ET.fromstring(raw)
        except ET.ParseError:
            raise SyncError(f"{public(url)} did not answer as a calendar server does") from None

    def _props(self, url: str, headers: Dict[str, str], depth: str = "0") -> List[Tuple[str, ET.Element]]:
        body = ('<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:resourcetype/><d:displayname/>'
                "<d:current-user-principal/><c:calendar-home-set/><c:supported-calendar-component-set/></d:prop></d:propfind>")
        answer = self._dav("PROPFIND", url, body, depth, headers)

        return [(urllib.parse.urljoin(url, (node.findtext("d:href", "", DAV) or "").strip()), node) for node in answer.iter("{DAV:}response")]

    def _calendars(self, url: str, headers: Dict[str, str]) -> List[Tuple[str, str]]:
        """The event calendars under an address: a calendar itself, a folder
        of them, or an account that says where its folder is."""
        for _ in range(4):
            found = self._props(url, headers)
            if not found:
                break
            href, node = found[0]
            if node.find(".//d:resourcetype/c:calendar", DAV) is not None:
                return [(href, node.findtext(".//d:displayname", "", DAV) or "calendar")]
            home_set = node.findtext(".//c:calendar-home-set/d:href", "", DAV).strip()
            principal = node.findtext(".//d:current-user-principal/d:href", "", DAV).strip()
            if home_set:
                url = urllib.parse.urljoin(href, home_set)
                break
            if not principal or urllib.parse.urljoin(href, principal) == url:
                break
            url = urllib.parse.urljoin(href, principal)

        calendars = []

        for href, node in self._props(url, headers, "1"):
            if node.find(".//d:resourcetype/c:calendar", DAV) is None:
                continue
            kinds = [c.get("name", "") for c in node.iter("{%s}comp" % DAV["c"])]
            if kinds and "VEVENT" not in kinds:
                continue
            calendars.append((href, node.findtext(".//d:displayname", "", DAV) or href.rstrip("/").rsplit("/", 1)[-1]))

        if not calendars:
            raise SyncError(f"no calendars found at {public(url)}")

        return calendars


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


def forget_old_shape(state: Dict[str, Any], store: Store) -> None:
    """What an earlier version of this tool stored, under names this one does
    not use, is taken out so that nothing is kept twice."""
    for kind, mark in (("threads", "messages"), ("events", "hash")):
        for key in [k for k, v in state.get(kind, {}).items() if mark not in v]:
            store.remove(state[kind].pop(key)["uri"])
            state.pop("mail_caught_up", None)


def sync_mail(box: Any, settings: Dict[str, Any], store: Store, state: Dict[str, Any], *, days: int, budget: int, bulk: bool, now: dt.datetime, log: Callable[[str], None]) -> int:
    """Conversations that are new or have a new message. Returns how many were written."""
    threads = state.setdefault("threads", {})
    folders = state.setdefault("folders", {})
    wanted = settings.get("folders") or default_folders(box.folders())
    fresh: Dict[str, Dict[str, Any]] = {}
    dirty: List[str] = []
    taken = pending = 0

    for folder in wanted:
        validity = box.open(folder)
        seen = folders.get(folder) or {}
        if seen.get("validity") != validity:
            # The server renumbered the folder: what was remembered of it
            # points nowhere now, and its messages are found again below.
            seen = {"validity": validity, "uid": 0}
            for entry in threads.values():
                entry["messages"] = [m for m in entry["messages"] if m["folder"] != folder]
        uids = box.after(seen["uid"]) if seen["uid"] else box.since((now - dt.timedelta(days=days)).date())

        for uid in uids:
            if taken >= budget:
                pending += 1
                continue
            raw = box.message(uid)
            seen["uid"] = uid
            if not raw:
                continue
            message = parse_message(raw)
            if message["bulk"] and not bulk:
                continue
            key = thread_key(message["root"])
            entry = threads.setdefault(key, {"uri": "", "messages": []})
            if any(m["id"] == message["id"] for m in entry["messages"]):
                continue
            entry["messages"].append({"folder": folder, "uid": uid, "id": message["id"]})
            fresh[f"{folder}\n{uid}"] = message
            if key not in dirty:
                dirty.append(key)
            taken += 1

        folders[folder] = seen

    opened = wanted[-1] if wanted else ""

    for key in dirty:
        entry = threads[key]
        messages = []
        for ref in sorted(entry["messages"], key=lambda r: r["folder"]):
            message = fresh.get(f"{ref['folder']}\n{ref['uid']}")
            if message is None:
                # An earlier message of the conversation: read it again.
                if ref["folder"] != opened:
                    box.open(ref["folder"])
                    opened = ref["folder"]
                raw = box.message(ref["uid"])
                message = parse_message(raw) if raw else None
            if message:
                messages.append(message)
        if not messages:
            continue
        uri, text = render_thread(key, messages)
        if entry["uri"] and entry["uri"] != uri:
            store.remove(entry["uri"])
        store.write(uri, text, known=bool(entry["uri"]))
        entry["uri"] = uri

    for key in [k for k, v in threads.items() if not v["uri"]]:
        del threads[key]

    log(f"mail: {len(dirty)} written, {pending} messages left for the next run, {len(threads)} conversations known")

    return len(dirty)


def sync_calendars(calendars: Calendars, sources: List[Dict[str, Any]], store: Store, state: Dict[str, Any], *, back: int, ahead: int, budget: int, now: dt.datetime, log: Callable[[str], None], agenda: Optional[Path] = None) -> int:
    """Events in the window, and the removal of those that have gone from it."""
    known = state.setdefault("events", {})
    # Counted from Monday, so the list of a repeating event's coming times is
    # rewritten once a week and not every day.
    monday = (now - dt.timedelta(days=now.weekday())).replace(hour=0, minute=0, second=0, microsecond=0, tzinfo=None)
    first, last = monday - dt.timedelta(days=back), monday + dt.timedelta(days=ahead + 7)
    seen = set()
    written = pending = 0
    rows: List[Dict[str, Any]] = []
    unread: List[Dict[str, str]] = []

    for index, source in enumerate(sources):
        for name, text in calendars.read(source, first, last):
            # Not held to the budget: the agenda is one small file, and half
            # a week is worse than none.
            found = agenda_rows(parse_ics(text), name, first, last)
            rows += found[0]
            unread += found[1]

            for event in parse_ics(text):
                # A changed single time of a repeating event; the event itself is what is stored.
                if event.get("RECURRENCE-ID") or _first(event, "STATUS")[1].upper() == "CANCELLED":
                    continue
                rendered = render_event(event, name, first, last, monday)
                if not rendered:
                    continue
                uri, body, start = rendered
                key = f"{index}/{name}/{_first(event, 'UID')[1]}"
                digest = hashlib.sha1(body.encode()).hexdigest()
                seen.add(key)
                before = known.get(key)
                if before and before["hash"] == digest and before["uri"] == uri:
                    continue
                if written >= budget:
                    pending += 1
                    continue
                if before and before["uri"] != uri:
                    store.remove(before["uri"])
                store.write(uri, body, known=bool(before))
                known[key] = {"hash": digest, "uri": uri, "start": start}
                written += 1

    removed = 0

    # Cancelled or moved out of the window. Events that have simply aged past
    # it stay: what happened last spring is still worth finding.
    for key in [k for k, v in known.items() if k not in seen and (v["uri"].split("/")[-2] == "repeating" or v.get("start", "") >= f"{first:%Y-%m-%d}")]:
        store.remove(known.pop(key)["uri"])
        removed += 1

    # After everything was read: a calendar that could not be reached raised
    # above, and the agenda of the last good run stays.
    if agenda and not store.dry_run:
        write_agenda(agenda, rows, unread, first, last, now)

    log(f"calendar: {written} written, {removed} removed, {pending} left for the next run, {len(known)} known")

    return written


def run(args: argparse.Namespace, fetch: Fetch = http, log: Callable[[str], None] = print, mailbox: Callable[[Dict[str, Any]], Any] = Mailbox) -> int:
    home().mkdir(parents=True, exist_ok=True, mode=0o700)
    settings = account()

    if not settings.get("mail") and not settings.get("calendars"):
        raise SyncError("nothing is connected; run `sync.py connect-mail` or `sync.py connect-calendar`")

    with open(home() / "run.lock", "a+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log("another run is still going; leaving it to finish")
            return 0

        state_path = home() / "state.json"
        state = read_json(state_path, {})
        store = Store(fetch, args.store, dry_run=args.dry_run)
        now = dt.datetime.now(dt.timezone.utc)
        done = 0

        try:
            if not args.dry_run:
                forget_old_shape(state, store)
            if settings.get("calendars"):
                done = sync_calendars(Calendars(fetch), settings["calendars"], store, state, back=args.calendar_back, ahead=args.calendar_ahead, budget=args.max, now=now, log=log, agenda=agenda_path())
            elif agenda_path() and agenda_path().exists() and not args.dry_run:
                # No calendar is connected any more: what it held is not kept.
                agenda_path().unlink()
            if settings.get("mail"):
                box = mailbox(settings["mail"])
                try:
                    sync_mail(box, settings["mail"], store, state, days=args.days, budget=max(0, args.max - done), bulk=args.bulk, now=now, log=log)
                finally:
                    box.close()
        finally:
            # What was written is remembered even when a later item fails.
            if not args.dry_run:
                state["last_run"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
                write_private(state_path, state)

    return 0


# ── Connecting ──────────────────────────────────────────────────────────────


def secret(prompt: str) -> str:
    """Typed unseen by a person; or one line of standard input, for a script."""
    value = getpass.getpass(prompt) if sys.stdin.isatty() else sys.stdin.readline()

    # Providers show an app password in groups of four; the spaces are not part of it.
    return value.strip().replace(" ", "") if re.fullmatch(r"[a-z ]{16,19}\s*", value) else value.strip()


def connect_mail(args: argparse.Namespace, ask: Callable[[str], str] = input, password: Callable[[str], str] = secret, mailbox: Callable[[Dict[str, Any]], Any] = Mailbox) -> None:
    address = (args.address or ask("Email address: ")).strip()
    known = PROVIDERS.get(address.rsplit("@", 1)[-1].lower(), {})
    host = args.host or known.get("imap") or ask("IMAP server (for example imap.example.com): ").strip()
    settings: Dict[str, Any] = {"host": host, "port": args.port, "user": args.user or address, "tls": not args.no_tls}

    if args.folders:
        settings["folders"] = [f.strip() for f in args.folders.split(",") if f.strip()]

    print("Use an app password: one your mail provider makes for this app alone and")
    print("that you can take back at any time. Not the password you sign in with.")
    settings["password"] = password("App password (not shown): ")

    if not settings["password"]:
        raise SyncError("no password given")

    box = mailbox(settings)
    try:
        folders = settings.get("folders") or default_folders(box.folders())
        for folder in folders:
            box.open(folder)
    finally:
        box.close()

    saved = account()
    saved["mail"] = settings
    write_private(home() / "account.json", saved)
    print(f"Connected to {host} as {settings['user']}. It will read: {', '.join(folders)}.")

    if known.get("caldav"):
        print(f"This provider's calendar is at {known['caldav']}: `connect-calendar --caldav {known['caldav']}`.")


def connect_calendar(args: argparse.Namespace, fetch: Fetch = http, password: Callable[[str], str] = secret) -> None:
    saved = account()

    if args.ics:
        source: Dict[str, Any] = {"kind": "ics", "url": args.ics.strip().replace("webcal://", "https://", 1)}
    elif args.caldav:
        mail = saved.get("mail") or {}
        source = {"kind": "caldav", "url": args.caldav.strip(), "user": args.user or mail.get("user") or ""}
        if not source["user"]:
            raise SyncError("give --user, the name this calendar account signs in with")
        source["password"] = password(f"App password for {source['user']} (not shown; empty to use the mail one): ") or mail.get("password", "")
        if not source["password"]:
            raise SyncError("no password given")
    else:
        raise SyncError("give --ics with a calendar's private address, or --caldav with a calendar server")

    if args.name:
        source["name"] = args.name

    now = dt.datetime.now()
    found = [(name, len(parse_ics(text))) for name, text in Calendars(fetch).read(source, now - dt.timedelta(days=30), now + dt.timedelta(days=90))]
    saved["calendars"] = [c for c in saved.get("calendars", []) if c["url"] != source["url"]] + [source]
    write_private(home() / "account.json", saved)
    print("Connected. " + "; ".join(f"{name}: {count} event{'s' if count != 1 else ''}" for name, count in found) + ".")


def disconnect(what: str) -> None:
    saved = account()
    saved.pop(what, None)
    write_private(home() / "account.json", saved)
    print(f"Forgotten: {what}. What was already stored stays in the store.")


def status(log: Callable[[str], None] = print) -> int:
    settings = account()
    state = read_json(home() / "state.json", {})
    mail = settings.get("mail")
    log(f"home:      {home()}")
    log(f"mail:      {mail['user'] + ' at ' + mail['host'] if mail else 'not connected'}")
    log(f"calendars: {', '.join(c['kind'] + ' at ' + (urllib.parse.urlsplit(c['url']).hostname or '?') for c in settings.get('calendars', [])) or 'not connected'}")
    log(f"last run:  {state.get('last_run', 'never')}")
    log(f"stored:    {len(state.get('threads', {}))} mail threads, {len(state.get('events', {}))} events")

    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Mail and calendars into the knowledge store, read only.")
    sub = parser.add_subparsers(dest="command", required=True)
    p_mail = sub.add_parser("connect-mail", help="say which mailbox to read; asks for an app password")
    p_mail.add_argument("--address", help="the email address (asked for when left out)")
    p_mail.add_argument("--host", help="the IMAP server, when it cannot be told from the address")
    p_mail.add_argument("--port", type=int, default=993)
    p_mail.add_argument("--user", help="the sign-in name, when it is not the address")
    p_mail.add_argument("--folders", help="folders to read, comma-separated (default: the inbox and sent mail)")
    p_mail.add_argument("--no-tls", action="store_true", help="for a test server on this machine only")
    p_cal = sub.add_parser("connect-calendar", help="add a calendar to read")
    p_cal.add_argument("--ics", help="a calendar's private iCalendar address")
    p_cal.add_argument("--caldav", help="a CalDAV server or calendar address")
    p_cal.add_argument("--user", help="the sign-in name for --caldav (default: the mail one)")
    p_cal.add_argument("--name", help="what to call this calendar")
    p_off = sub.add_parser("disconnect", help="forget the mailbox or the calendars")
    p_off.add_argument("what", choices=["mail", "calendars"])
    sub.add_parser("status", help="what is here, without any secret")
    p_run = sub.add_parser("run", help="fetch what changed and store it")
    p_run.add_argument("--days", type=int, default=90, help="how far back the first mail pass goes (default 90)")
    p_run.add_argument("--calendar-back", type=int, default=30, help="days of past events (default 30)")
    p_run.add_argument("--calendar-ahead", type=int, default=90, help="days of coming events (default 90)")
    p_run.add_argument("--max", type=int, default=100, help="most documents written in one run (default 100); the rest wait for the next")
    p_run.add_argument("--bulk", action="store_true", help="also store newsletters and other mail sent to a list")
    p_run.add_argument("--store", default=os.environ.get("OPENVIKING_ENDPOINT", "http://127.0.0.1:1933"), help="OpenViking's address")
    p_run.add_argument("--dry-run", action="store_true", help="fetch and render, write nothing")
    args = parser.parse_args(argv)

    try:
        if args.command == "connect-mail":
            connect_mail(args)
        elif args.command == "connect-calendar":
            connect_calendar(args)
        elif args.command == "disconnect":
            disconnect(args.what)
        elif args.command == "status":
            return status()
        else:
            return run(args)
        return 0
    except SyncError as error:
        print(f"knowledge-sync: {error}", file=sys.stderr)
        return 1
    except (imaplib.IMAP4.error, OSError) as error:
        print(f"knowledge-sync: could not reach the server: {str(error)[:200]}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
