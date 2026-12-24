"""Phones that sign in with a token of their own.

Pairing is two steps. The host mints a short-lived, one-use code and shows it
as a QR code (`new_code`). The phone trades that code for a token (`redeem`)
and from then on presents the token as its sign-in; `PhoneTokens` is the
provider that tells Hermes's sign-in gate the token is good.

So no password is typed or carried in the QR code, every phone can be turned
away by itself (`forget`), and a code that was photographed, logged or left on
a screen is worth nothing once it has been used or ten minutes have passed.

Only hashes are kept: the file is useless for signing in.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from . import devices

FILENAME = "phones.json"
CODE_SECONDS = 600
MAX_PHONES = 32
MAX_CODES = 8
# A token is good for as long as the phone stays paired; Hermes wants an expiry
# on every session it is told about, so it is told "a day from now" each time.
SESSION_SECONDS = 86400
PROVIDER = "polyflow-phone"

_lock = threading.Lock()
_NAME = re.compile(r"[^\w .,'()\-]+", re.UNICODE)


def path() -> Path:
    return devices.store_path().parent / FILENAME


def _digest(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def _load() -> Dict[str, Any]:
    try:
        data = json.loads(path().read_text())
    except (FileNotFoundError, ValueError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    data.setdefault("phones", {})
    data.setdefault("codes", {})

    return data


def _save(data: Dict[str, Any]) -> None:
    target = path()
    target.parent.mkdir(parents=True, exist_ok=True)
    handle = tempfile.NamedTemporaryFile("w", dir=target.parent, delete=False)
    with handle:
        json.dump(data, handle, indent=2)
        handle.write("\n")
    os.chmod(handle.name, 0o600)
    os.replace(handle.name, target)


def _label(text: Any, fallback: str) -> str:
    return _NAME.sub("", str(text or "")).strip()[:48] or fallback


def _live_codes(data: Dict[str, Any], now: float) -> Dict[str, Any]:
    return {key: code for key, code in data["codes"].items() if float(code.get("expires") or 0) > now}


def new_code(label: str = "", *, now: Optional[float] = None) -> str:
    """A code one phone can trade for a token, once, within ten minutes."""
    now = time.time() if now is None else now
    code = secrets.token_urlsafe(24)
    with _lock:
        data = _load()
        live = _live_codes(data, now)
        # The oldest waiting codes make room: a forgotten terminal is not a way in.
        for key in sorted(live, key=lambda k: live[k]["expires"])[: max(0, len(live) - MAX_CODES + 1)]:
            del live[key]
        live[_digest(code)] = {"expires": now + CODE_SECONDS, "label": _label(label, "")}
        data["codes"] = live
        _save(data)

    return code


def redeem(code: str, name: str = "", *, now: Optional[float] = None) -> Optional[Dict[str, str]]:
    """Trade a code for a phone's token. None for a code that is wrong, used or too old."""
    now = time.time() if now is None else now
    if not isinstance(code, str) or not code:
        return None
    with _lock:
        data = _load()
        live = _live_codes(data, now)
        entry = live.pop(_digest(code), None)
        data["codes"] = live
        if entry is None or len(data["phones"]) >= MAX_PHONES:
            _save(data)
            return None
        phone = "phone-" + secrets.token_hex(4)
        token = secrets.token_urlsafe(32)
        data["phones"][phone] = {
            "label": entry.get("label") or _label(name, "Phone"),
            "token": _digest(token),
            "pairedAt": int(now),
        }
        _save(data)

    return {"id": phone, "token": token}


def verify(token: str) -> Optional[str]:
    """The paired phone this token belongs to, if any."""
    if not isinstance(token, str) or not token:
        return None
    presented = _digest(token)
    found = None
    for phone, entry in _load()["phones"].items():
        if hmac.compare_digest(str(entry.get("token") or ""), presented):
            found = phone

    return found


def phones() -> List[Dict[str, Any]]:
    """Paired phones, without anything that could sign in."""
    return [
        {"id": phone, "label": entry.get("label") or "", "pairedAt": entry.get("pairedAt")}
        for phone, entry in sorted(_load()["phones"].items(), key=lambda item: item[1].get("pairedAt") or 0)
    ]


def forget(phone: str) -> bool:
    with _lock:
        data = _load()
        gone = data["phones"].pop(phone, None) is not None
        if gone:
            _save(data)

    return gone


def provider() -> Any:
    """The sign-in provider Hermes asks about a token. Needs Hermes to be importable."""
    from hermes_cli.dashboard_auth import DashboardAuthProvider
    from hermes_cli.dashboard_auth.base import RefreshExpiredError, Session

    class PhoneTokens(DashboardAuthProvider):
        """Vouches for a paired phone's token: a bearer header, or `?token=` on a socket."""

        name = PROVIDER
        display_name = "Paired phone"
        supports_password = False
        supports_session = True
        # Nothing to show on a sign-in page: a phone pairs by scanning a code.
        interactive_login = False
        # Every phone is the owner's; there are no other accounts.
        single_account = True

        def start_login(self, *, redirect_uri: str) -> Any:
            raise NotImplementedError("a phone pairs by scanning a code")

        def complete_login(self, **_: Any) -> Any:
            raise NotImplementedError("a phone pairs by scanning a code")

        def verify_session(self, *, access_token: str) -> Optional[Any]:
            phone = verify(access_token)
            if phone is None:
                return None

            return Session(
                user_id="polyflow", email="", display_name="Paired phone", org_id="",
                provider=self.name, expires_at=int(time.time()) + SESSION_SECONDS,
                access_token=access_token, refresh_token="",
            )

        def refresh_session(self, *, refresh_token: str) -> Any:
            raise RefreshExpiredError("a paired phone's token has nothing to refresh")

        def revoke_session(self, *, refresh_token: str) -> None:
            return None

    return PhoneTokens()
