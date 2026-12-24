#!/opt/hermes/.venv/bin/python
"""Pair a watch with the bridge inside this Hermes: `polyflow-pair <id> [label]`.

Prints the token the watch presents and nothing else. The bridge reads new
pairings as devices connect, so Hermes is not restarted.
"""

import json
import os
import pwd
import secrets
import sys
from pathlib import Path

PATH = Path(os.environ.get("HERMES_HOME", "/opt/data")) / "polyflow_agents_push" / "charm" / "config.json"


def main() -> None:
    if len(sys.argv) < 2 or not sys.argv[1].replace("-", "").replace("_", "").isalnum():
        sys.exit("give the watch a name of letters, digits, - and _")
    config = json.loads(PATH.read_text())
    token = secrets.token_hex(16)
    config.setdefault("devices", {})[sys.argv[1]] = {"token": token, "label": " ".join(sys.argv[2:]).strip(), "pairedAt": int(__import__("time").time())}
    tmp = PATH.with_name(PATH.name + ".new")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as out:
        json.dump(config, out, indent=2)
    owner = pwd.getpwnam("hermes")
    if os.geteuid() == 0:
        os.chown(tmp, owner.pw_uid, owner.pw_gid)
    os.replace(tmp, PATH)
    print(token)


if __name__ == "__main__":
    main()
