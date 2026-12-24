#!/usr/bin/env python3
"""knowledge_sync, without Google or a store: `python3 host/knowledge_sync/test_sync.py`.

A fake `fetch` stands in for both. What is checked is what would be wrong to
get wrong: that only read-only access is asked for and kept, that the token is
private, that a thread and an event become the text a model will read, and that
a second run writes nothing it has already written.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import json
import os
import stat
import sys
import tempfile
import unittest
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import sync  # noqa: E402


def b64(text: str) -> str:
    return base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")


def message(sender: str, when_ms: int, text: str, *, subject: str = "Lease renewal", html_only: bool = False) -> dict:
    part = {"mimeType": "text/html", "body": {"data": b64(f"<style>p{{}}</style><p>{text}</p>")}} if html_only \
        else {"mimeType": "text/plain", "body": {"data": b64(text)}}

    return {
        "internalDate": str(when_ms),
        "labelIds": ["INBOX", "CATEGORY_PERSONAL"],
        "payload": {
            "mimeType": "multipart/mixed",
            "headers": [{"name": "Subject", "value": subject}, {"name": "From", "value": sender}, {"name": "To", "value": "me@example.com"}],
            "parts": [part, {"mimeType": "application/pdf", "filename": "lease.pdf", "body": {"attachmentId": "a1"}}],
        },
    }


THREAD = {
    "id": "t1",
    "messages": [
        message("Ana <ana@example.com>", 1796000000000, "The new lease starts on the 1st.\n\nAna"),
        message("Ben <ben@example.com>", 1796090000000, "Works for me.\n\nOn Tue, Dec 1, 2026 Ana wrote:\n> The new lease starts on the 1st.", html_only=False),
    ],
}

EVENT = {
    "id": "ev/1", "status": "confirmed", "updated": "2026-12-20T10:00:00Z", "summary": "Dentist",
    "start": {"dateTime": "2026-12-29T09:30:00-05:00"}, "end": {"dateTime": "2026-12-29T10:00:00-05:00"},
    "location": "Riverside Dental", "description": "Bring the <b>insurance card</b>.",
    "attendees": [{"email": "me@example.com", "responseStatus": "accepted"}, {"email": "room@example.com", "resource": True}],
}


class Fake:
    """Google and OpenViking, as one `fetch`."""

    def __init__(self) -> None:
        self.threads = {"t1": ("h1", THREAD)}
        self.events = [EVENT]
        self.store: dict = {}
        self.calls: list = []
        self.token_scope = " ".join(sync.SCOPES)

    def __call__(self, method: str, url: str, *, headers=None, body=None, timeout=60):
        parts = urllib.parse.urlsplit(url)
        query = urllib.parse.parse_qs(parts.query)
        self.calls.append((method, parts.path))

        def ok(data):
            return 200, json.dumps(data).encode()

        if url.startswith(sync.TOKEN_URL):
            return ok({"access_token": "at", "expires_in": 3600, "refresh_token": "rt", "scope": self.token_scope})
        if parts.path.endswith("/threads"):
            self.last_query = query["q"][0]
            return ok({"threads": [{"id": k, "historyId": v[0]} for k, v in self.threads.items()]})
        if "/threads/" in parts.path:
            return ok(self.threads[parts.path.rsplit("/", 1)[-1]][1])
        if parts.path.endswith("/calendarList"):
            return ok({"items": [{"id": "primary@example.com", "summary": "Personal", "primary": True}, {"id": "hidden", "summary": "Hidden"}]})
        if parts.path.endswith("/events"):
            return ok({"items": self.events})
        if parts.path == "/api/v1/content/write":
            sent = json.loads(body)
            exists = sent["uri"] in self.store
            if (sent["mode"] == "create") == exists:
                return (409 if exists else 404), b"{}"
            self.store[sent["uri"]] = sent["content"]
            return ok({"status": "ok"})
        if parts.path == "/api/v1/fs" and method == "DELETE":
            return (200, b"{}") if self.store.pop(query["uri"][0], None) is not None else (404, b"{}")

        raise AssertionError(f"unexpected call {method} {url}")


class Case(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        os.environ["KNOWLEDGE_SYNC_HOME"] = self.dir.name
        self.home = Path(self.dir.name)
        (self.home / "client.json").write_text(json.dumps({"installed": {"client_id": "cid", "client_secret": "cs"}}))
        self.fake = Fake()
        self.lines: list = []

    def tearDown(self) -> None:
        self.dir.cleanup()

    def sign_in(self) -> None:
        sync.save_token({"access_token": "at", "expires_in": 3600, "refresh_token": "rt", "scope": " ".join(sync.SCOPES)})

    def run_once(self, **over) -> None:
        args = argparse.Namespace(days=90, calendar_back=30, calendar_ahead=90, max=100, store="http://store", dry_run=False)
        vars(args).update(over)
        sync.run(args, fetch=self.fake, log=self.lines.append)


class Access(Case):
    def test_only_reading_is_asked_for(self) -> None:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(sync.consent_url("cid", "st", "ver")).query)
        self.assertEqual(sorted(query["scope"][0].split()), sorted(sync.SCOPES))
        self.assertTrue(all(scope.endswith(".readonly") for scope in sync.SCOPES))
        self.assertEqual(query["code_challenge_method"], ["S256"])

    def test_a_token_that_can_do_more_is_not_kept(self) -> None:
        with self.assertRaises(sync.SyncError):
            sync.save_token({"access_token": "at", "refresh_token": "rt", "scope": sync.SCOPES[0] + " https://www.googleapis.com/auth/gmail.send"})
        self.assertFalse((self.home / "token.json").exists())

    def test_the_token_is_private(self) -> None:
        self.sign_in()
        self.assertEqual(stat.S_IMODE((self.home / "token.json").stat().st_mode), 0o600)

    def test_sign_in_checks_the_pasted_address(self) -> None:
        with self.assertRaises(sync.SyncError):
            sync.code_from("http://127.0.0.1:8765/?state=other&code=c", "mine")
        with self.assertRaises(sync.SyncError):
            sync.code_from("http://127.0.0.1:8765/?state=mine&error=access_denied", "mine")
        self.assertEqual(sync.code_from(" http://127.0.0.1:8765/?state=mine&code=c1&scope=x \n", "mine"), "c1")

    def test_sign_in_end_to_end(self) -> None:
        def ask(_prompt: str) -> str:
            state = urllib.parse.parse_qs(urllib.parse.urlsplit(self.printed_url()).query)["state"][0]
            return f"http://127.0.0.1:8765/?state={state}&code=c1"

        import contextlib
        import io
        self.out = io.StringIO()
        with contextlib.redirect_stdout(self.out):
            sync.auth(fetch=self.fake, ask=ask)
        self.assertEqual(json.loads((self.home / "token.json").read_text())["refresh_token"], "rt")

    def printed_url(self) -> str:
        return next(line.strip() for line in self.out.getvalue().splitlines() if line.strip().startswith(sync.AUTH_URL))

    def test_an_expired_token_is_refreshed(self) -> None:
        sync.write_private(self.home / "token.json", {"access_token": "old", "expires_at": 0, "refresh_token": "rt", "scope": " ".join(sync.SCOPES)})
        self.assertEqual(sync.access_token(self.fake), "at")


class Text(Case):
    def test_a_thread_reads_as_a_conversation(self) -> None:
        uri, text = sync.render_thread(THREAD)
        self.assertEqual(uri, "viking://resources/mail/2026-11/t1.md")
        self.assertIn("# Email: Lease renewal", text)
        self.assertIn("Thread of 2 messages", text)
        self.assertIn("The new lease starts on the 1st.", text)
        self.assertIn("Works for me.", text)
        self.assertEqual(text.count("The new lease starts on the 1st."), 1, "the quoted reply is dropped")
        self.assertIn("Attachments (not stored): lease.pdf", text)
        self.assertNotIn("CATEGORY_", text)

    def test_html_mail_loses_its_tags_and_styles(self) -> None:
        _, text = sync.render_thread({"id": "t2", "messages": [message("A <a@example.com>", 1796000000000, "Hello &amp; welcome", html_only=True)]})
        self.assertIn("Hello & welcome", text)
        self.assertNotIn("<p>", text)
        self.assertNotIn("p{}", text)

    def test_a_long_message_is_cut(self) -> None:
        _, text = sync.render_thread({"id": "t3", "messages": [message("A <a@example.com>", 1796000000000, "word " * 5000)]})
        self.assertIn("[cut short]", text)
        self.assertLess(len(text), sync.MESSAGE_CHARS + 600)

    def test_an_event_reads_as_an_appointment(self) -> None:
        uri, text = sync.render_event(EVENT, "Personal")
        self.assertEqual(uri, "viking://resources/calendar/2026-12/ev_1.md")
        self.assertIn("# Calendar: Dentist", text)
        self.assertIn("When: 2026-12-29T09:30:00-05:00", text)
        self.assertIn("Where: Riverside Dental", text)
        self.assertIn("Bring the insurance card.", text)
        self.assertNotIn("room@example.com", text)


class Runs(Case):
    def test_a_run_stores_mail_and_events_and_the_next_writes_nothing(self) -> None:
        self.sign_in()
        self.run_once()
        self.assertEqual(sorted(self.fake.store), ["viking://resources/calendar/2026-12/ev_1.md", "viking://resources/mail/2026-11/t1.md"])
        self.assertIn("newer_than:90d", self.fake.last_query)
        self.assertIn("-in:spam", self.fake.last_query)
        self.assertEqual(stat.S_IMODE((self.home / "state.json").stat().st_mode), 0o600)

        writes = sum(1 for call in self.fake.calls if call[1] == "/api/v1/content/write")
        self.run_once()
        self.assertEqual(sum(1 for call in self.fake.calls if call[1] == "/api/v1/content/write"), writes)
        self.assertIn("newer_than:3d", self.fake.last_query, "after the first pass it looks back a few days")

    def test_a_new_reply_rewrites_its_thread(self) -> None:
        self.sign_in()
        self.run_once()
        longer = dict(THREAD, messages=THREAD["messages"] + [message("Ana <ana@example.com>", 1796100000000, "Signed and sent.")])
        self.fake.threads["t1"] = ("h2", longer)
        self.run_once()
        self.assertIn("Signed and sent.", self.fake.store["viking://resources/mail/2026-11/t1.md"])

    def test_a_cancelled_event_leaves_the_store(self) -> None:
        self.sign_in()
        self.run_once()
        self.fake.events = []
        self.run_once()
        self.assertNotIn("viking://resources/calendar/2026-12/ev_1.md", self.fake.store)

    def test_a_moved_event_moves(self) -> None:
        self.sign_in()
        self.run_once()
        self.fake.events = [dict(EVENT, updated="2026-12-21T10:00:00Z", start={"dateTime": "2027-01-05T09:30:00-05:00"})]
        self.run_once()
        self.assertEqual([u for u in self.fake.store if "/calendar/" in u], ["viking://resources/calendar/2027-01/ev_1.md"])

    def test_the_budget_leaves_the_rest_for_the_next_run(self) -> None:
        self.sign_in()
        self.fake.threads = {f"t{i}": (f"h{i}", dict(THREAD, id=f"t{i}")) for i in range(5)}
        self.run_once(max=3)
        self.assertEqual(len(self.fake.store), 3)
        self.assertFalse(json.loads((self.home / "state.json").read_text()).get("mail_caught_up"))
        self.run_once(max=10)
        self.assertEqual(len(self.fake.store), 6)
        self.assertTrue(json.loads((self.home / "state.json").read_text())["mail_caught_up"])

    def test_a_dry_run_writes_nothing(self) -> None:
        self.sign_in()
        self.run_once(dry_run=True)
        self.assertEqual(self.fake.store, {})
        self.assertFalse((self.home / "state.json").exists())

    def test_a_store_that_already_has_the_file_is_overwritten(self) -> None:
        self.sign_in()
        self.fake.store["viking://resources/mail/2026-11/t1.md"] = "from a run that was stopped"
        self.run_once()
        self.assertIn("Lease renewal", self.fake.store["viking://resources/mail/2026-11/t1.md"])

    def test_not_signed_in_is_said_plainly(self) -> None:
        with self.assertRaises(sync.SyncError) as caught:
            self.run_once()
        self.assertIn("sync.py auth", str(caught.exception))


if __name__ == "__main__":
    unittest.main(verbosity=1)
