"""Start OpenViking on the two local models, with a key from the first minute.

On the first start this makes the root key (kept in /data, which no other
container mounts) and, once the server answers, a user key in /keys for the
sync and for the agent host. Nothing is ever served without a key.
"""

import json
import os
import secrets
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request

CONF, USER_KEY = "/data/ov.conf", "/keys/user.key"
URL = "http://127.0.0.1:1933"


def write_private(path: str, text: str) -> None:
    fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as handle:
        handle.write(text)
    os.replace(path + ".tmp", path)


def config() -> dict:
    try:
        root = json.load(open(CONF))["server"]["root_api_key"]
    except (OSError, KeyError, ValueError):
        root = secrets.token_urlsafe(32)
    chat = open("/models/chat.name").read().strip()
    conf = {
        "storage": {"workspace": "/data/workspace"},
        "server": {"root_api_key": root},
        "embedding": {"dense": {
            "provider": "openai", "model": "embedding", "api_base": "http://embed:8080/v1",
            "api_key": "no-key", "dimension": 1024, "input": "text",
        }},
        "vlm": {
            "provider": "openai", "model": chat, "api_base": "http://model:8080/v1", "api_key": "no-key",
            "temperature": 0.0, "max_retries": 2, "max_concurrent": 1,
            # Thinking models otherwise spend the summary's budget on reasoning.
            "extra_request_body": {"chat_template_kwargs": {"enable_thinking": False}},
        },
    }
    write_private(CONF, json.dumps(conf, indent=2))
    return conf


def call(method: str, path: str, key: str, body=None):
    request = urllib.request.Request(URL + path, json.dumps(body).encode() if body is not None else None,
                                     {"Content-Type": "application/json", "X-API-Key": key}, method=method)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, {}
    except OSError:
        return 0, {}


def user_key(root: str) -> None:
    if os.path.exists(USER_KEY):
        return
    for _ in range(120):
        if call("GET", "/health", root)[0] == 200:
            break
        time.sleep(1)
    else:
        sys.exit("the store did not start")
    if not any(a.get("account_id") == "default" for a in call("GET", "/api/v1/admin/accounts", root)[1].get("result") or []):
        call("POST", "/api/v1/admin/accounts", root, {"account_id": "default", "admin_user_id": "default"})
    status, answer = call("POST", "/api/v1/admin/accounts/default/users", root, {"user_id": "default", "role": "admin"})
    if status != 200:
        # The user is there from an earlier start whose key was lost: a new one.
        status, answer = call("POST", "/api/v1/admin/accounts/default/users/default/key", root)
    key = (answer.get("result") or {}).get("user_key")
    if not key:
        sys.exit(f"the store would not make a user key (status {status})")
    write_private(USER_KEY, key)
    print("store: user key made", flush=True)


def main() -> None:
    conf = config()
    server = subprocess.Popen(["openviking-server", "--host", "0.0.0.0", "--port", "1933", "--config", CONF])
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: server.terminate())
    user_key(conf["server"]["root_api_key"])
    sys.exit(server.wait())


if __name__ == "__main__":
    main()
