#!/usr/bin/env python3
"""knowledge_sync, without a mail server or a store: `python3 host/knowledge_sync/test_sync.py`.

A fake mailbox, a fake calendar server and a fake store stand in for the real
ones. What is checked is what would be wrong to get wrong: that a mailbox is
only ever read, that the password is private and goes nowhere but its server,
that a conversation and an event become the text a model will read, and that a
second run writes nothing it has already written.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import stat
import sys
import tempfile
import unittest
import urllib.parse
from email.message import EmailMessage
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import sync  # noqa: E402

FIRST, LAST = dt.datetime(2026, 11, 21), dt.datetime(2027, 3, 28)


def mail(sender: str, when: str, text: str, *, subject: str = "Lease renewal", mid: str = "<a@x>", reply_to: str = "",
         html_only: bool = False, attach: bool = False, **headers: str) -> bytes:
    message = EmailMessage()
    message["Subject"], message["From"], message["To"] = subject, sender, "me@example.com"
    message["Date"], message["Message-ID"] = when, mid
    if reply_to:
        message["In-Reply-To"], message["References"] = reply_to, reply_to
    for name, value in headers.items():
        message[name.replace("_", "-")] = value
    if html_only:
        message.set_content(f"<style>p{{}}</style><p>{text}</p>", subtype="html")
    else:
        message.set_content(text)
    if attach:
        message.add_attachment(b"%PDF", maintype="application", subtype="pdf", filename="lease.pdf")

    return message.as_bytes()


FIRST_MAIL = mail("Ana <ana@example.com>", "Tue, 01 Dec 2026 10:00:00 +0000", "The new lease starts on the 1st.\n\nAna", attach=True)
REPLY = mail("Ben <ben@example.com>", "Wed, 02 Dec 2026 11:00:00 +0000",
             "Works for me.\n\nOn Tue, Dec 1, 2026 Ana wrote:\n> The new lease starts on the 1st.", mid="<b@x>", reply_to="<a@x>")


def ics(*events: str) -> str:
    return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-CALNAME:Personal\r\n" + "".join(events) + "END:VCALENDAR\r\n"


def soon(days: int, hour: int = 9, minute: int = 30) -> dt.datetime:
    """A time `days` from today: the runs below look at a window around now."""
    return (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=days)).replace(hour=hour, minute=minute, second=0, microsecond=0, tzinfo=None)


def event(uid: str = "ev-1", *, summary: str = "Dentist", start: str = "DTSTART;TZID=America/New_York:20261229T093000",
          end: str = "DTEND;TZID=America/New_York:20261229T100000", extra: str = "") -> str:
    return (f"BEGIN:VEVENT\r\nUID:{uid}\r\nSUMMARY:{summary}\r\n{start}\r\n{end}\r\nLOCATION:Riverside Dental\\, 2nd floor\r\n"
            "DESCRIPTION:Bring the insurance card.\\nArrive early.\r\n"
            "ATTENDEE;CN=Me;PARTSTAT=ACCEPTED:mailto:me@example.com\r\nATTENDEE;CUTYPE=ROOM;CN=Room 2:mailto:room@example.com\r\n"
            "BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Not the event's\r\nEND:VALARM\r\n"
            f"{extra}END:VEVENT\r\n")


def coming(days: int = 6, uid: str = "ev-1") -> str:
    when = soon(days)
    return event(uid, start=f"DTSTART:{when:%Y%m%dT%H%M%S}Z", end=f"DTEND:{when + dt.timedelta(minutes=30):%Y%m%dT%H%M%S}Z")


class FakeBox:
    """A mailbox with the same reading methods as `sync.Mailbox`, and no others."""

    def __init__(self, folders: dict) -> None:
        self.data = folders          # name -> {uid: raw bytes}
        self.validity = {name: 7 for name in folders}
        self.current = ""
        self.fetched: list = []

    def folders(self):
        return [(name, ["\\Sent"] if name == "Sent" else []) for name in self.data]

    def open(self, folder: str) -> int:
        self.current = folder
        return self.validity[folder]

    def since(self, day):
        return sorted(self.data[self.current])

    def after(self, uid: int):
        return sorted(u for u in self.data[self.current] if u > uid)

    def message(self, uid: int):
        self.fetched.append((self.current, uid))
        return self.data[self.current].get(uid)

    def close(self) -> None:
        pass


class FakeWeb:
    """A calendar address and OpenViking, as one `fetch`."""

    def __init__(self) -> None:
        self.calendar = ics(coming())
        self.store: dict = {}
        self.calls: list = []

    def __call__(self, method: str, url: str, *, headers=None, body=None, timeout=60):
        parts = urllib.parse.urlsplit(url)
        query = urllib.parse.parse_qs(parts.query)
        self.calls.append((method, parts.hostname, parts.path, dict(headers or {})))

        if parts.hostname == "calendar.example.com":
            return 200, self.calendar.encode()
        if parts.path == "/api/v1/content/write":
            sent = json.loads(body)
            exists = sent["uri"] in self.store
            if (sent["mode"] == "create") == exists:
                return (409 if exists else 404), b"{}"
            self.store[sent["uri"]] = sent["content"]
            return 200, b'{"status": "ok"}'
        if parts.path == "/api/v1/fs" and method == "DELETE":
            return (200, b"{}") if self.store.pop(query["uri"][0], None) is not None else (404, b"{}")

        raise AssertionError(f"unexpected call {method} {url}")


class Case(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        os.environ["KNOWLEDGE_SYNC_HOME"] = self.dir.name
        os.environ.pop("KNOWLEDGE_SYNC_ALLOW_PLAINTEXT", None)
        self.home = Path(self.dir.name)
        self.web = FakeWeb()
        self.box = FakeBox({"INBOX": {1: FIRST_MAIL}, "Sent": {}})
        self.lines: list = []

    def connect(self, mail: bool = True, calendar: bool = True) -> None:
        saved = {}
        if mail:
            saved["mail"] = {"host": "imap.example.com", "port": 993, "user": "me@example.com", "password": "pw", "tls": True}
        if calendar:
            saved["calendars"] = [{"kind": "ics", "url": "https://calendar.example.com/private-abc/basic.ics"}]
        sync.write_private(self.home / "account.json", saved)

    def run_once(self, **over) -> None:
        args = argparse.Namespace(days=90, calendar_back=30, calendar_ahead=90, max=100, bulk=False, store="http://store", dry_run=False)
        vars(args).update(over)
        sync.run(args, fetch=self.web, log=self.lines.append, mailbox=lambda settings: self.box)

    def docs(self, kind: str) -> list:
        return sorted(uri for uri in self.web.store if f"/{kind}/" in uri)


class Imap:
    """What `imaplib` would be, recording every command it is given."""

    def __init__(self, host, port, **kwargs) -> None:
        self.where, self.kwargs, self.commands = (host, port), kwargs, []

    def login(self, user, password):
        self.commands.append(("LOGIN", user))
        return "OK", [b"done"]

    def list(self):
        self.commands.append(("LIST",))
        return "OK", [b'(\\HasNoChildren) "/" "INBOX"', b'(\\HasNoChildren \\Sent) "/" "[Gmail]/Sent Mail"', b'(\\Trash) "/" "Bin"']

    def select(self, name, readonly=False):
        self.commands.append(("EXAMINE" if readonly else "SELECT", name))
        return "OK", [b"3"]

    def response(self, code):
        return code, [b"42"]

    def uid(self, command, *args):
        self.commands.append((command, *[a for a in args if a]))
        if command == "SEARCH":
            return "OK", [b"3 1 2"]
        if "RFC822.SIZE" in args[-1]:
            return "OK", [b"1 (UID 1 RFC822.SIZE 900)"]
        return "OK", [(b"1 (UID 1 BODY[] {5}", FIRST_MAIL), b")"]

    def logout(self):
        self.commands.append(("LOGOUT",))


class Access(Case):
    SETTINGS = {"host": "imap.example.com", "port": 993, "user": "me@example.com", "password": "pw"}

    def box_over(self, **settings):
        made = []
        box = sync.Mailbox({**self.SETTINGS, **settings}, connect=lambda *a, **k: made.append(Imap(*a, **k)) or made[-1])
        return box, made[0]

    def test_a_mailbox_is_opened_for_reading_and_left_unread(self) -> None:
        box, imap = self.box_over()
        self.assertEqual(sync.default_folders(box.folders()), ["INBOX", "[Gmail]/Sent Mail"])
        self.assertEqual(box.open("INBOX"), 42)
        self.assertEqual(box.since(dt.date(2026, 9, 24)), [1, 2, 3])
        self.assertEqual(box.after(1), [2, 3])
        self.assertEqual(box.message(1), FIRST_MAIL)
        box.close()

        names = [command[0] for command in imap.commands]
        self.assertEqual(sorted(set(names)), ["EXAMINE", "FETCH", "LIST", "LOGIN", "LOGOUT", "SEARCH"])
        bodies = [c[-1] for c in imap.commands if c[0] == "FETCH" and "BODY" in c[-1]]
        self.assertTrue(bodies and all("BODY.PEEK[" in b for b in bodies), bodies)

    def test_nothing_in_the_mailbox_class_can_write(self) -> None:
        source = Path(sync.__file__).read_text()
        body = source[source.index("class Mailbox:"):source.index("def _imap_text")]
        for word in ("imap.store", "imap.append", "expunge", "delete", "imap.copy", "imap.create", "imap.rename", "STORE", "readonly=False", '"RFC822"', "BODY["):
            self.assertNotIn(word, body.replace("BODY.PEEK[", ""), word)

    def test_mail_is_read_over_tls_unless_the_server_is_this_machine(self) -> None:
        _, imap = self.box_over()
        self.assertIn("ssl_context", imap.kwargs)
        with self.assertRaises(sync.SyncError):
            self.box_over(tls=False)
        _, local = self.box_over(tls=False, host="127.0.0.1")
        self.assertNotIn("ssl_context", local.kwargs)

    def test_a_calendar_is_read_over_https_only(self) -> None:
        with self.assertRaises(sync.SyncError):
            list(sync.Calendars(self.web).read({"kind": "ics", "url": "http://calendar.example.com/x.ics"}, FIRST, LAST))

    def test_the_account_is_private(self) -> None:
        self.connect()
        self.assertEqual(stat.S_IMODE((self.home / "account.json").stat().st_mode), 0o600)

    def test_the_password_goes_to_its_own_server_and_nowhere_else(self) -> None:
        sync.write_private(self.home / "account.json", {"calendars": [
            {"kind": "caldav", "url": "https://dav.example.com/cal/", "user": "me", "password": "pw"}]})
        seen = []

        def web(method, url, *, headers=None, body=None, timeout=60):
            host = urllib.parse.urlsplit(url).hostname
            seen.append((host, method, "Authorization" in (headers or {})))
            if host == "dav.example.com" and method == "PROPFIND":
                return 207, (b'<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/cal/</d:href>'
                             b"<d:propstat><d:prop><d:resourcetype><c:calendar/></d:resourcetype><d:displayname>Work</d:displayname></d:prop></d:propstat></d:response></d:multistatus>")
            if host == "dav.example.com":
                return 207, ('<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop>'
                             f"<c:calendar-data>{ics(coming())}</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>").encode()
            return self.web(method, url, headers=headers, body=body, timeout=timeout)

        args = argparse.Namespace(days=90, calendar_back=30, calendar_ahead=90, max=100, bulk=False, store="http://store", dry_run=False)
        sync.run(args, fetch=web, log=self.lines.append)
        self.assertEqual({method for host, method, _ in seen if host == "dav.example.com"}, {"PROPFIND", "REPORT"})
        self.assertTrue(all(sent == (host == "dav.example.com") for host, _, sent in seen), seen)
        self.assertEqual(len(self.docs("calendar")), 1)
        self.assertIn("- Calendar: Work", self.web.store[self.docs("calendar")[0]])

    def test_a_private_calendar_address_is_not_logged(self) -> None:
        self.assertEqual(sync.public("https://calendar.example.com/private-abc/basic.ics"), "https://calendar.example.com/…")
        self.connect()
        sync.status(self.lines.append)
        self.assertNotIn("private-abc", "\n".join(self.lines))
        self.assertNotIn("pw", "\n".join(self.lines).split())

    def test_connecting_checks_the_sign_in_before_keeping_it(self) -> None:
        args = argparse.Namespace(address="me@gmail.com", host=None, port=993, user=None, folders=None, no_tls=False)
        sync.connect_mail(args, password=lambda prompt: "abcdefghijklmnop", mailbox=lambda settings: self.box)
        kept = json.loads((self.home / "account.json").read_text())["mail"]
        self.assertEqual((kept["host"], kept["user"], kept["tls"]), ("imap.gmail.com", "me@gmail.com", True))

        def refused(settings):
            raise sync.SyncError("the mail server refused the sign-in")

        with self.assertRaises(sync.SyncError):
            sync.connect_mail(argparse.Namespace(address="x@icloud.com", host=None, port=993, user=None, folders=None, no_tls=False),
                              password=lambda prompt: "wrong", mailbox=refused)
        self.assertEqual(json.loads((self.home / "account.json").read_text())["mail"]["user"], "me@gmail.com")


class Text(Case):
    def test_a_conversation_reads_as_one(self) -> None:
        uri, text = sync.render_thread("k1", [sync.parse_message(REPLY), sync.parse_message(FIRST_MAIL)])
        self.assertEqual(uri, "viking://resources/mail/2026-12/k1.md")
        self.assertIn("# Email: Lease renewal", text)
        self.assertIn("Thread of 2 messages, 2026-12-01 to 2026-12-02", text)
        self.assertLess(text.index("## Ana"), text.index("## Ben"))
        self.assertIn("Attachments (not stored): lease.pdf", text)
        self.assertIn("Works for me.", text)
        self.assertEqual(text.count("The new lease starts on the 1st."), 1, "the quoted reply is dropped")
        self.assertNotIn("%PDF", text)

    def test_a_reply_belongs_to_the_message_it_answers(self) -> None:
        first, reply = sync.parse_message(FIRST_MAIL), sync.parse_message(REPLY)
        self.assertEqual(reply["root"], first["id"])
        self.assertEqual(sync.thread_key(reply["root"]), sync.thread_key(first["root"]))

    def test_html_mail_loses_its_tags_and_styles(self) -> None:
        message = sync.parse_message(mail("Ana <ana@example.com>", "Tue, 01 Dec 2026 10:00:00 +0000", "Rent is due <b>Friday</b>.", html_only=True))
        _, text = sync.render_thread("k", [message])
        self.assertIn("Rent is due Friday.", text)
        self.assertNotIn("<b>", text)
        self.assertNotIn("p{}", text)

    def test_encoded_headers_are_read(self) -> None:
        raw = FIRST_MAIL.replace(b"From: Ana <ana@example.com>", b"From: =?utf-8?b?Wm/DqQ==?= <zoe@example.com>").replace(
            b"Subject: Lease renewal", b"Subject: =?utf-8?q?Caf=C3=A9_on_Friday?=")
        message = sync.parse_message(raw)
        self.assertEqual((message["from"], message["subject"]), ("Zoé <zoe@example.com>", "Café on Friday"))

    def test_a_long_message_is_cut(self) -> None:
        message = sync.parse_message(mail("Ana <ana@example.com>", "Tue, 01 Dec 2026 10:00:00 +0000", "word " * 5000))
        _, text = sync.render_thread("k", [message])
        self.assertIn("[cut short]", text)
        self.assertLess(len(text), sync.MESSAGE_CHARS + 600)

    def test_an_event_reads_as_an_appointment(self) -> None:
        uri, text, start = sync.render_event(sync.parse_ics(ics(event()))[0], "Personal", FIRST, LAST)
        self.assertEqual((uri, start), ("viking://resources/calendar/2026-12/ev-1.md", "2026-12-29"))
        self.assertIn("# Calendar: Dentist", text)
        self.assertIn("- When: Tuesday 2026-12-29 09:30 (America/New_York) to 10:00", text)
        self.assertIn("- Where: Riverside Dental, 2nd floor", text)
        self.assertIn("Bring the insurance card.\nArrive early.", text)
        self.assertIn("- Guests: Me (accepted)", text)
        self.assertNotIn("Room 2", text)
        self.assertNotIn("Not the event's", text, "an alarm inside an event is not the event")

    def test_an_all_day_event_names_its_days(self) -> None:
        one = sync.render_event(sync.parse_ics(ics(event(start="DTSTART;VALUE=DATE:20261231", end="DTEND;VALUE=DATE:20270101")))[0], "P", FIRST, LAST)
        self.assertIn("- When: Thursday 2026-12-31 (all day)", one[1])
        trip = sync.render_event(sync.parse_ics(ics(event(start="DTSTART;VALUE=DATE:20261231", end="DTEND;VALUE=DATE:20270103")))[0], "P", FIRST, LAST)
        self.assertIn("- When: Thursday 2026-12-31 to Saturday 2027-01-02 (all day)", trip[1])

    def test_folded_lines_and_quoted_colons_are_read(self) -> None:
        text = ics("BEGIN:VEVENT\r\nUID:f1\r\nSUMMARY:A very long\r\n  title\r\nDTSTART:20261230T150000Z\r\n"
                   'ORGANIZER;CN="Smith: Ana":mailto:ana@example.com\r\nEND:VEVENT\r\n')
        _, body, _ = sync.render_event(sync.parse_ics(text)[0], "P", FIRST, LAST)
        self.assertIn("# Calendar: A very long title", body)
        self.assertIn("- When: Wednesday 2026-12-30 15:00 (UTC)", body)
        self.assertIn("- Organizer: Smith: Ana", body)

    def test_an_event_outside_the_window_is_left_out(self) -> None:
        old = event(start="DTSTART:20250101T090000Z", end="DTEND:20250101T100000Z")
        self.assertIsNone(sync.render_event(sync.parse_ics(ics(old))[0], "P", FIRST, LAST))


class Repeating(Case):
    START = dt.datetime(2026, 12, 1, 9, 0)   # a Tuesday

    def days(self, rule: str, start=None, skipped=()):
        found = sync.expand(start or self.START, rule, dt.datetime(2026, 12, 21), dt.datetime(2027, 1, 20), skipped)
        return None if found is None else [f"{d:%m-%d}" for d in found]

    def test_weekly(self) -> None:
        self.assertEqual(self.days("FREQ=WEEKLY"), ["12-22", "12-29", "01-05", "01-12", "01-19"])
        self.assertEqual(self.days("FREQ=WEEKLY;INTERVAL=2"), ["12-29", "01-12"])
        self.assertEqual(self.days("FREQ=WEEKLY;BYDAY=MO,TH")[:4], ["12-21", "12-24", "12-28", "12-31"])

    def test_daily_on_weekdays(self) -> None:
        self.assertEqual(self.days("FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR")[:6], ["12-21", "12-22", "12-23", "12-24", "12-25", "12-28"])

    def test_monthly(self) -> None:
        self.assertEqual(self.days("FREQ=MONTHLY"), ["01-01"])
        self.assertEqual(self.days("FREQ=MONTHLY;BYDAY=2TU"), ["01-12"])
        self.assertEqual(self.days("FREQ=MONTHLY;BYDAY=-1TH"), ["12-31"])
        self.assertEqual(self.days("FREQ=MONTHLY", start=dt.datetime(2026, 10, 31, 9, 0)), ["12-31"], "a month without a 31st is skipped")

    def test_yearly(self) -> None:
        self.assertEqual(self.days("FREQ=YEARLY", start=dt.datetime(2020, 1, 5, 0, 0)), ["01-05"])

    def test_it_ends_when_the_rule_says(self) -> None:
        self.assertEqual(self.days("FREQ=WEEKLY;UNTIL=20261229T235959Z"), ["12-22", "12-29"])
        self.assertEqual(self.days("FREQ=WEEKLY;COUNT=4"), ["12-22"], "the first three were before the window")
        self.assertEqual(self.days("FREQ=WEEKLY;COUNT=2"), [])

    def test_a_skipped_time_is_skipped(self) -> None:
        self.assertEqual(self.days("FREQ=WEEKLY", skipped=[dt.datetime(2026, 12, 29, 9, 0)])[:2], ["12-22", "01-05"])

    def test_a_rule_it_does_not_know_is_not_guessed_at(self) -> None:
        self.assertIsNone(self.days("FREQ=MONTHLY;BYSETPOS=-1;BYDAY=MO,TU,WE,TH,FR"))
        self.assertIsNone(self.days("FREQ=HOURLY"))

    def test_a_repeating_event_is_one_document_with_its_coming_times(self) -> None:
        weekly = event("standup", summary="Standup", start="DTSTART;TZID=Europe/London:20261201T090000", end="DTEND;TZID=Europe/London:20261201T091500",
                       extra="RRULE:FREQ=WEEKLY;BYDAY=TU\r\nEXDATE;TZID=Europe/London:20261229T090000\r\n")
        uri, text, _ = sync.render_event(sync.parse_ics(ics(weekly))[0], "Work", dt.datetime(2026, 12, 21), dt.datetime(2027, 1, 20))
        self.assertEqual(uri, "viking://resources/calendar/repeating/standup.md")
        self.assertIn("- Repeats: every week on Tuesday, at 09:00 (Europe/London), for 15 min", text)
        self.assertIn("- Next 4 times: Tuesday 2026-12-22 09:00 (Europe/London); Tuesday 2027-01-05", text)
        self.assertNotIn("2026-12-29", text)

    def test_a_repeating_event_that_has_ended_is_left_out(self) -> None:
        over = event("old", start="DTSTART:20250101T090000Z", end="DTEND:20250101T100000Z", extra="RRULE:FREQ=WEEKLY;COUNT=3\r\n")
        self.assertIsNone(sync.render_event(sync.parse_ics(ics(over))[0], "P", FIRST, LAST))


class Runs(Case):
    def test_a_run_stores_mail_and_events_and_the_next_writes_nothing(self) -> None:
        self.connect()
        self.run_once()
        self.assertEqual(len(self.docs("mail")), 1)
        self.assertEqual(len(self.docs("calendar")), 1)
        writes = sum(1 for c in self.web.calls if c[2] == "/api/v1/content/write")
        self.box.fetched.clear()
        self.run_once()
        self.assertEqual(sum(1 for c in self.web.calls if c[2] == "/api/v1/content/write"), writes)
        self.assertEqual(self.box.fetched, [], "nothing is read twice")

    def test_a_new_reply_rewrites_its_conversation(self) -> None:
        self.connect(calendar=False)
        self.run_once()
        self.box.data["Sent"][1] = REPLY
        self.run_once()
        self.assertEqual(len(self.docs("mail")), 1)
        text = self.web.store[self.docs("mail")[0]]
        self.assertIn("Thread of 2 messages", text)
        self.assertIn("Works for me.", text)
        self.assertIn("The new lease starts on the 1st.", text, "the earlier message was read again for the rewrite")

    def test_the_same_message_in_two_folders_is_stored_once(self) -> None:
        self.connect(calendar=False)
        self.box.data["Sent"][5] = FIRST_MAIL
        self.run_once()
        self.assertIn("Thread of 1 message,", self.web.store[self.docs("mail")[0]])

    def test_newsletters_are_left_out_unless_asked_for(self) -> None:
        self.connect(calendar=False)
        self.box.data["INBOX"][2] = mail("Shop <news@shop.example>", "Thu, 03 Dec 2026 10:00:00 +0000", "50% off", subject="Sale", mid="<n@x>",
                                         List_Unsubscribe="<https://shop.example/u>")
        self.run_once()
        self.assertEqual(len(self.docs("mail")), 1)
        self.box.validity["INBOX"] = 8
        self.run_once(bulk=True)
        self.assertEqual(len(self.docs("mail")), 2)

    def test_a_renumbered_folder_is_read_again_without_storing_twice(self) -> None:
        self.connect(calendar=False)
        self.run_once()
        self.box.validity["INBOX"] = 8
        self.box.data["INBOX"] = {40: FIRST_MAIL, 41: REPLY}
        self.run_once()
        self.assertEqual(len(self.docs("mail")), 1)
        self.assertIn("Thread of 2 messages", self.web.store[self.docs("mail")[0]])

    def test_a_cancelled_event_leaves_the_store(self) -> None:
        self.connect(mail=False)
        self.run_once()
        self.web.calendar = ics()
        self.run_once()
        self.assertEqual(self.docs("calendar"), [])

    def test_a_moved_event_moves(self) -> None:
        self.connect(mail=False)
        self.run_once()
        before = self.docs("calendar")
        later = soon(50)
        self.web.calendar = ics(event(start=f"DTSTART:{later:%Y%m%dT%H%M%S}Z", end=f"DTEND:{later:%Y%m%dT%H%M%S}Z"))
        self.run_once()
        self.assertEqual(self.docs("calendar"), [f"viking://resources/calendar/{later:%Y-%m}/ev-1.md"])
        self.assertNotEqual(self.docs("calendar"), before)

    def test_the_budget_leaves_the_rest_for_the_next_run(self) -> None:
        self.connect(calendar=False)
        for n in range(2, 6):
            self.box.data["INBOX"][n] = mail("Ana <ana@example.com>", "Thu, 03 Dec 2026 10:00:00 +0000", f"Note {n}", subject=f"Note {n}", mid=f"<m{n}@x>")
        self.run_once(max=3)
        self.assertEqual(len(self.docs("mail")), 3)
        self.assertIn("2 messages left for the next run", self.lines[-1])
        self.run_once(max=3)
        self.assertEqual(len(self.docs("mail")), 5)

    def test_a_dry_run_writes_nothing(self) -> None:
        self.connect()
        self.run_once(dry_run=True)
        self.assertEqual(self.web.store, {})
        self.assertFalse((self.home / "state.json").exists())

    def test_a_store_that_already_has_the_file_is_overwritten(self) -> None:
        self.connect(mail=False)
        uri = f"viking://resources/calendar/{soon(6):%Y-%m}/ev-1.md"
        self.web.store[uri] = "left by a run that was cut off"
        self.run_once()
        self.assertIn("# Calendar: Dentist", self.web.store[uri])

    def test_what_the_google_version_stored_is_taken_out(self) -> None:
        self.connect(mail=False)
        self.web.store["viking://resources/mail/2026-12/t1.md"] = "old"
        sync.write_private(self.home / "state.json", {"threads": {"t1": {"history": "h1", "uri": "viking://resources/mail/2026-12/t1.md"}}, "mail_caught_up": True})
        self.run_once()
        self.assertEqual(self.docs("mail"), [])
        self.assertEqual(json.loads((self.home / "state.json").read_text())["threads"], {})

    def test_nothing_connected_is_said_plainly(self) -> None:
        with self.assertRaisesRegex(sync.SyncError, "nothing is connected"):
            self.run_once()


class Agenda(Case):
    """Every time every event is held, as rows the agent's calendar tool picks from by date."""

    FIRST, LAST = dt.datetime(2026, 12, 21), dt.datetime(2027, 1, 20)

    def rows(self, *events: str):
        return sync.agenda_rows(sync.parse_ics(ics(*events)), "Work", self.FIRST, self.LAST)

    def test_an_event_is_a_row_with_its_day_and_times_as_written(self) -> None:
        rows, unread = self.rows(event())
        self.assertEqual(unread, [])
        self.assertEqual(rows, [{"date": "2026-12-29", "title": "Dentist", "calendar": "Work", "start": "09:30", "end": "10:00",
                                 "zone": "America/New_York", "where": "Riverside Dental, 2nd floor"}])

    def test_an_all_day_event_names_its_last_day_and_not_the_morning_after(self) -> None:
        trip = event("trip", summary="Trip", start="DTSTART;VALUE=DATE:20261228", end="DTEND;VALUE=DATE:20261231")
        one = event("day", summary="Holiday", start="DTSTART;VALUE=DATE:20270101", end="DTEND;VALUE=DATE:20270102")
        rows, _ = self.rows(trip, one)
        self.assertEqual([(r["date"], r.get("endDate"), r["allDay"]) for r in rows], [("2026-12-28", "2026-12-30", True), ("2027-01-01", None, True)])

    def test_a_repeating_event_is_a_row_each_time_it_is_held(self) -> None:
        weekly = event("standup", summary="Standup", start="DTSTART;TZID=Europe/London:20261201T090000", end="DTEND;TZID=Europe/London:20261201T091500",
                       extra="RRULE:FREQ=WEEKLY;BYDAY=TU\r\nEXDATE;TZID=Europe/London:20261229T090000\r\n")
        rows, _ = self.rows(weekly)
        self.assertEqual([r["date"] for r in rows], ["2026-12-22", "2027-01-05", "2027-01-12", "2027-01-19"])
        self.assertEqual({(r["start"], r["end"]) for r in rows}, {("09:00", "09:15")})

    def test_one_time_moved_is_held_when_it_was_moved_to(self) -> None:
        weekly = event("standup", summary="Standup", start="DTSTART:20261201T090000Z", end="DTEND:20261201T091500Z", extra="RRULE:FREQ=WEEKLY;BYDAY=TU\r\n")
        moved = event("standup", summary="Standup (moved)", start="DTSTART:20261223T140000Z", end="DTEND:20261223T141500Z",
                      extra="RECURRENCE-ID:20261222T090000Z\r\n")
        dropped = event("standup", start="DTSTART:20270105T090000Z", end="DTEND:20270105T091500Z", extra="RECURRENCE-ID:20270105T090000Z\r\nSTATUS:CANCELLED\r\n")
        rows, _ = self.rows(weekly, moved, dropped)
        self.assertEqual(sorted((r["date"], r["start"]) for r in rows), [("2026-12-23", "14:00"), ("2026-12-29", "09:00"), ("2027-01-12", "09:00"), ("2027-01-19", "09:00")])

    def test_what_is_outside_the_window_or_cancelled_is_left_out(self) -> None:
        old = event("old", start="DTSTART:20250101T090000Z", end="DTEND:20250101T100000Z")
        off = event("off", extra="STATUS:CANCELLED\r\n")
        self.assertEqual(self.rows(old, off), ([], []))

    def test_a_rule_it_cannot_work_out_is_named_and_not_guessed_at(self) -> None:
        odd = event("odd", summary="Payday", extra="RRULE:FREQ=MONTHLY;BYSETPOS=-1;BYDAY=MO,TU,WE,TH,FR\r\n")
        rows, unread = self.rows(odd)
        self.assertEqual(rows, [])
        self.assertEqual(unread, [{"title": "Payday", "calendar": "Work", "rule": "FREQ=MONTHLY;BYSETPOS=-1;BYDAY=MO,TU,WE,TH,FR"}])

    def test_a_run_writes_the_agenda_whole_and_only_where_one_is_asked_for(self) -> None:
        self.connect(mail=False)
        self.run_once()
        self.assertEqual([p.name for p in self.home.iterdir() if "agenda" in p.name], [])

        path = self.home / "out" / "agenda.json"
        os.environ["KNOWLEDGE_SYNC_AGENDA"] = str(path)
        self.addCleanup(os.environ.pop, "KNOWLEDGE_SYNC_AGENDA", None)
        self.run_once()
        body = json.loads(path.read_text())
        self.assertEqual((body["version"], [r["title"] for r in body["events"]], body["unread"]), (1, ["Dentist"], []))
        self.assertLess(body["from"], body["events"][0]["date"])
        self.assertEqual(path.stat().st_mode & 0o777, 0o644)
        self.assertEqual([p.name for p in path.parent.iterdir()], ["agenda.json"])

    def test_a_dry_run_writes_no_agenda_and_a_calendar_taken_away_takes_it_too(self) -> None:
        path = self.home / "agenda.json"
        os.environ["KNOWLEDGE_SYNC_AGENDA"] = str(path)
        self.addCleanup(os.environ.pop, "KNOWLEDGE_SYNC_AGENDA", None)
        self.connect()
        self.run_once(dry_run=True)
        self.assertFalse(path.exists())
        self.run_once()
        self.assertTrue(path.exists())
        self.connect(calendar=False)
        self.run_once()
        self.assertFalse(path.exists())


if __name__ == "__main__":
    unittest.main(verbosity=1)
