"""Start Hermes as the bundle's private agent.

Runs first in the container, as root, and then hands over to Hermes's own
entrypoint. Before that it puts in place what `hermes setup` would have asked
a person for: which model, which memory, which plugins, and the login.

    start.py             write the configuration, then run `hermes serve`
    start.py login-init  make the login if there is none; print the password once
    start.py login-new   replace the login; print the new password once

The password is never stored: `/login/auth.env` holds its scrypt hash and the
secret that signs sessions.
"""

from __future__ import annotations

import os
import secrets
import shutil
import sys
from pathlib import Path

HOME = Path(os.environ.get("HERMES_HOME", "/opt/data"))
LOGIN = Path(os.environ.get("POLYFLOW_LOGIN_FILE", "/login/auth.env"))
MODELS = Path(os.environ.get("POLYFLOW_MODELS_DIR", "/models"))
STORE_KEY = Path(os.environ.get("POLYFLOW_STORE_KEY_FILE", "/keys/user.key"))
PLUGINS = Path("/opt/polyflow/plugins")
HERMES = "/opt/hermes/docker/entrypoint-dispatch.sh"

USERNAME = "polyflow"
MODEL_URL = os.environ.get("POLYFLOW_MODEL_URL", "http://model:8080/v1")
STORE_URL = os.environ.get("POLYFLOW_STORE_URL", "http://store:1933")
# What the private agent may do: read and write its memory, and ask. No shell,
# no files, no browser, nothing that sends.
TOOLSETS = ["memory", "clarify"]
# The phone, the watch and the desktop app all reach Hermes through `serve`,
# which takes its tools from the "cli" row.
PLATFORMS = ["cli"]
OURS = ("OPENVIKING_ENDPOINT", "OPENVIKING_API_KEY", "OPENVIKING_AGENT")


def hermes_ids() -> tuple[int, int]:
    import pwd

    user = pwd.getpwnam("hermes")
    return user.pw_uid, user.pw_gid


def write_private(path: Path, text: str) -> None:
    """Write a file only the agent can read."""
    uid, gid = hermes_ids()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".new")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as out:
        out.write(text)
    os.chown(tmp, uid, gid)
    os.replace(tmp, path)


def make_login() -> str:
    """Write a new login and return its password, which is kept nowhere."""
    sys.path.insert(0, "/opt/hermes")
    from plugins.dashboard_auth.basic import hash_password

    password = "-".join(secrets.token_hex(3) for _ in range(4))
    write_private(
        LOGIN,
        f"HERMES_DASHBOARD_BASIC_AUTH_USERNAME={USERNAME}\n"
        f"HERMES_DASHBOARD_BASIC_AUTH_PASSWORD_HASH={hash_password(password)}\n"
        f"HERMES_DASHBOARD_BASIC_AUTH_SECRET={secrets.token_urlsafe(48)}\n",
    )
    return password


def read_env(path: Path) -> dict[str, str]:
    values = {}
    for line in path.read_text().splitlines():
        name, sep, value = line.partition("=")
        if sep and not name.startswith("#"):
            values[name.strip()] = value
    return values


def config_yaml(model: str) -> str:
    toolsets = "".join(
        f"  {platform}:\n" + "".join(f"    - {tool}\n" for tool in TOOLSETS) for platform in PLATFORMS
    )
    return f"""# Written by the bundle at every start: changes made here do not last.
# Everything this agent uses runs on this machine.
model:
  provider: custom
  base_url: {MODEL_URL}
  default: {model}
  api_key: none
  # Hermes refuses a window under 64,000; the real one is the model server's.
  context_length: 64000
agent:
  max_turns: 8
  reasoning_effort: none
memory:
  memory_enabled: true
  user_profile_enabled: true
  provider: openviking
  openviking:
    endpoint: {STORE_URL}
    agent: hermes
display:
  show_reasoning: false
plugins:
  enabled:
    - polyflow_agents_push
  disabled: []
platform_toolsets:
{toolsets}"""


def prepare() -> None:
    if not LOGIN.exists():
        sys.exit("No login yet. Start the bundle with `polyflow-host up`, which makes one.")
    for wanted in (MODELS / "chat.name", STORE_KEY):
        if not wanted.exists():
            sys.exit(f"{wanted} is missing: the model and the store have to start first.")

    uid, gid = hermes_ids()
    HOME.mkdir(parents=True, exist_ok=True)
    os.chown(HOME, uid, gid)

    # The plugins as built, replacing an older copy; the record of what is
    # installed is kept once written.
    target = HOME / "plugins"
    target.mkdir(exist_ok=True)
    os.chown(target, uid, gid)
    for source in PLUGINS.iterdir():
        dest = target / source.name
        if source.is_dir():
            shutil.rmtree(dest, ignore_errors=True)
            shutil.copytree(source, dest, symlinks=True)
        elif not dest.exists():
            shutil.copy2(source, dest)
        else:
            continue
        for root, dirs, files in os.walk(dest) if dest.is_dir() else [(str(dest.parent), [], [dest.name])]:
            for name in [*dirs, *files]:
                os.lchown(os.path.join(root, name), uid, gid)
        os.lchown(dest, uid, gid)

    model = (MODELS / "chat.name").read_text().strip()
    write_private(HOME / "config.yaml", config_yaml(model))

    env_file = HOME / ".env"
    kept = []
    if env_file.exists():
        kept = [line for line in env_file.read_text().splitlines() if line.partition("=")[0].strip() not in OURS]
    ours = [
        f"OPENVIKING_ENDPOINT={STORE_URL}",
        f"OPENVIKING_API_KEY={STORE_KEY.read_text().strip()}",
        "OPENVIKING_AGENT=hermes",
    ]
    write_private(env_file, "\n".join([*kept, *ours]) + "\n")


def main(argv: list[str]) -> None:
    command = argv[0] if argv else "serve"
    if command == "login-init":
        if LOGIN.exists():
            return
        print(make_login())
    elif command == "login-new":
        print(make_login())
    elif command == "serve":
        prepare()
        os.environ.update(read_env(LOGIN))
        os.execv(HERMES, [HERMES, "serve", "--host", "0.0.0.0", "--port", "9119", "--skip-build"])
    else:
        sys.exit(f"unknown command: {command}")


if __name__ == "__main__":
    main(sys.argv[1:])
