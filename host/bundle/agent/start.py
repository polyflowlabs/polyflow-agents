"""Start Hermes with the bundle's agents.

Runs first in the container, as root, and then hands over to Hermes's own
entrypoint. Before that it puts in place what `hermes setup` would have asked
a person for: which model, which memory, which plugins, and the login.

There are two agents in the one Hermes:

    private  the default profile. The local model, the store as its memory,
             and no tool that runs or sends anything. It can build an app
             for the phone, and save a file there. With a cloud agent
             connected it can also hand that agent a task, once the person
             has read the task on their phone and allowed it.
    cloud    a profile that exists once a provider is connected. A cloud
             model with every tool; its shell and files are in the sandbox
             container, which cannot reach the store.

    start.py             write the configuration, then run `hermes serve`
    start.py login-init  make the login if there is none; print the password once
    start.py login-new   replace the login; print the new password once
    start.py cloud-set <model> [url]
                         keep a cloud provider's key, read from standard input
    start.py cloud-off   forget it

The password is never stored: `/login/auth.env` holds its scrypt hash and the
secret that signs sessions.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import subprocess
import sys
from pathlib import Path

HOME = Path(os.environ.get("HERMES_HOME", "/opt/data"))
LOGIN = Path(os.environ.get("POLYFLOW_LOGIN_FILE", "/login/auth.env"))
MODELS = Path(os.environ.get("POLYFLOW_MODELS_DIR", "/models"))
STORE_KEY = Path(os.environ.get("POLYFLOW_STORE_KEY_FILE", "/keys/user.key"))
CLOUD = Path(os.environ.get("POLYFLOW_CLOUD_FILE", "/cloud/provider.env"))
SANDBOX_AUTH = Path(os.environ.get("POLYFLOW_SANDBOX_AUTH_DIR", "/sandbox-auth"))
PLUGINS = Path("/opt/polyflow/plugins")
HERMES = "/opt/hermes/docker/entrypoint-dispatch.sh"

USERNAME = "polyflow"
MODEL_URL = os.environ.get("POLYFLOW_MODEL_URL", "http://model:8080/v1")
STORE_URL = os.environ.get("POLYFLOW_STORE_URL", "http://store:1933")
# The phone plugin's own toolset: building an app the phone runs, and saving a
# file by its content. Both agents get it. Its tools only write into the
# plugin's store in this container; they run nothing, read no file here and
# open no connection, so they give the cloud agent no way to the store's key.
APPS_TOOLSET = "apps"
# The phone plugin's other toolset: one tool, with which the private agent
# hands a task to the cloud agent. The private agent gets it, and only while a
# cloud agent is connected. The cloud agent never does: it could hand nothing
# to anyone but itself, and it is given nothing this file does not name.
HANDOFF_TOOLSET = "handoff"
# And its third: one tool that lists the person's events between two dates,
# from a file the sync writes and this container can only read. The private
# agent gets it. The cloud agent never does: nothing that came from the
# person's account is given to it.
CALENDAR_TOOLSET = "calendar"
# Every toolset the phone plugin brings. Hermes turns a plugin's toolset on by
# itself unless it is "known" for the platform and left out of the platform's
# list, so both agents are told of both names and each list says which it has.
PLUGIN_TOOLSETS = [APPS_TOOLSET, HANDOFF_TOOLSET, CALENDAR_TOOLSET]
# What the private agent may do: read and write its memory, ask, and hand the
# phone something it made. No shell, no files, no browser, nothing that sends.
TOOLSETS = ["memory", "clarify", APPS_TOOLSET, CALENDAR_TOOLSET]
# One hand-off may wait ten minutes for the person's answer and fifteen for the
# cloud agent's work. Hermes gives up on a tool call after seven unless told.
HANDOFF_SECONDS = 1560
# The phone, the watch and the desktop app all reach Hermes through `serve`,
# which takes its tools from the "cli" row.
PLATFORMS = ["cli"]
OURS = ("OPENVIKING_ENDPOINT", "OPENVIKING_API_KEY", "OPENVIKING_AGENT")
CLOUD_KEY = "POLYFLOW_CLOUD_KEY"
# What the cloud agent may do. With an SSH shell, Hermes puts the screen and
# the computer-use driver in the sandbox as well, so each of these either runs
# there or cannot open a file in this container. A toolset joins this list
# only after that has been shown for it.
#
# Not here: "browser". Its Chromium does run in the sandbox, but its main tool
# (browser_exec) runs the model's Python in THIS container, where the store's
# key can be read, and Hermes has no switch for one tool of a toolset. The
# cloud agent browses through computer use, on the sandbox's desktop.
#
# "apps" is the phone plugin's (see APPS_TOOLSET). It is how this agent's work
# reaches the phone at all: the files it writes are in the sandbox, where the
# plugin cannot read them.
CLOUD_TOOLSETS = ["terminal", "file", "code_execution", "computer_use", "web", "skills", "todo",
                  "memory", "session_search", "clarify", APPS_TOOLSET]
# Shell and file tools run here, not in this container.
SANDBOX = """# Never the screen or the browser in this container: beside the shell, or not at all.
bot_desktop:
  placement: terminal
terminal:
  backend: ssh
  ssh_host: sandbox
  ssh_user: pn
  ssh_port: 22
  ssh_key: {key}
  cwd: /home/pn
"""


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


def set_env(path: Path, ours: dict[str, str], names: tuple[str, ...]) -> None:
    """Put our lines in an environment file, keeping the ones Hermes added."""
    kept = []
    if path.exists():
        kept = [line for line in path.read_text().splitlines() if line.partition("=")[0].strip() not in names]
    write_private(path, "\n".join([*kept, *(f"{name}={value}" for name, value in ours.items())]) + "\n")


def known_plugin_toolsets() -> str:
    """Name the plugin's toolsets, so that one left out of a list below is off and not on by default."""
    return "known_plugin_toolsets:\n" + "".join(
        f"  {platform}:\n" + "".join(f"    - {tool}\n" for tool in PLUGIN_TOOLSETS) for platform in PLATFORMS
    )


def cloud_yaml(model: str, url: str, key_file: Path) -> str:
    """The cloud agent: a model somewhere else, and the sandbox for its hands."""
    if url:
        provider = f"  provider: custom\n  base_url: {url}\n  api_key: ${{{CLOUD_KEY}}}\n"
    else:
        provider = "  provider: openrouter\n"
    return f"""# Written by the bundle at every start: changes made here do not last.
# This agent uses a model outside this machine. It has no memory provider and
# no key to the store, and what it runs, it runs in the sandbox container.
model:
{provider}  default: {model}
{SANDBOX.format(key=key_file)}{VOICE}plugins:
  enabled:
    - polyflow_agents_push
  disabled: []
# Hermes adds nothing to itself: what runs here is what the image was built with.
security:
  allow_lazy_installs: false
# A plugin toolset named here and not listed below is off for this agent.
{known_plugin_toolsets()}platform_toolsets:
  cli:
{"".join(f"    - {tool}" + chr(10) for tool in CLOUD_TOOLSETS)}"""


# Speech is made and understood on this machine. Left unset, Hermes speaks
# through an online voice, which would send every answer read aloud there.
VOICE = """tts:
  provider: piper
  piper:
    voice: en_US-ljspeech-medium
    voices_dir: /opt/polyflow/voices
stt:
  provider: local
"""


def config_yaml(model: str, handoff: bool = False) -> str:
    """The private agent. `handoff` is whether there is a cloud agent it may hand a task to."""
    tools = [*TOOLSETS, HANDOFF_TOOLSET] if handoff else TOOLSETS
    toolsets = "".join(
        f"  {platform}:\n" + "".join(f"    - {tool}\n" for tool in tools) for platform in PLATFORMS
    )
    waiting = (
        "# A hand-off waits for the person and then for the cloud agent.\n"
        f"timeouts:\n  tools:\n    sequential_call: {HANDOFF_SECONDS}\n    concurrent_batch: {HANDOFF_SECONDS}\n"
        if handoff else ""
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
{VOICE}plugins:
  enabled:
    - polyflow_agents_push
  disabled: []
# Hermes adds nothing to itself: what runs here is what the image was built with.
security:
  allow_lazy_installs: false
{waiting}# A plugin toolset named here and not listed below is off for this agent.
{known_plugin_toolsets()}platform_toolsets:
{toolsets}"""


def prepare_watch(uid: int, gid: int) -> str:
    """Let the watch bridge, which runs inside Hermes, talk to Hermes.

    It needs a credential of its own, and the login's password is kept nowhere
    to give it. So each start makes a token, hands it to Hermes as its session
    token and to the bridge in its settings. Paired devices are kept. Returns
    the token.
    """
    token = secrets.token_urlsafe(32)
    folder = HOME / "polyflow_agents_push" / "charm"
    folder.mkdir(parents=True, exist_ok=True)
    for path in (folder.parent, folder):
        os.chown(path, uid, gid)
    path = folder / "config.json"
    try:
        config = json.loads(path.read_text())
    except (FileNotFoundError, ValueError):
        config = {}
    # Watch turns run as the private agent: the default profile.
    config["hermes"] = {"url": "http://127.0.0.1:9119", "token": token}
    config["fake_hermes"] = False
    config.setdefault("devices", {})
    write_private(path, json.dumps(config, indent=2) + "\n")

    return token


# The one plugin the cloud agent is given. Named, not "whatever is installed":
# a plugin added later for the private agent must not reach the cloud agent by
# being copied into a folder.
SHARED_PLUGIN = "polyflow_agents_push"


def share_plugin(profile: Path, uid: int, gid: int) -> None:
    """Let the cloud agent load the phone plugin.

    Hermes finds plugins per profile: a profile's turns see what is under its
    own `plugins/`, whatever the profile's config says is enabled. Without
    this the cloud agent had the `apps` toolset in its config and no tools
    behind it, so asked for an app it wrote a file in the sandbox, where the
    phone cannot reach.

    A link, not a copy: one plugin on disk, replaced in one place when the
    image is. What the plugin keeps (apps, devices) stays in the one store
    under the main home either way; it asks Hermes for the process's home,
    not the profile's.
    """
    folder = profile / "plugins"
    folder.mkdir(exist_ok=True)
    os.chown(folder, uid, gid)
    link = folder / SHARED_PLUGIN
    if link.is_symlink() or link.exists():
        if link.is_dir() and not link.is_symlink():
            shutil.rmtree(link)
        else:
            link.unlink()
    link.symlink_to(HOME / "plugins" / SHARED_PLUGIN)


def prepare() -> str:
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
    # The hand-off tool only where there is a cloud agent to hand to.
    write_private(HOME / "config.yaml", config_yaml(model, handoff=CLOUD.exists()))
    set_env(HOME / ".env", {
        "OPENVIKING_ENDPOINT": STORE_URL,
        "OPENVIKING_API_KEY": STORE_KEY.read_text().strip(),
        "OPENVIKING_AGENT": "hermes",
    }, OURS)

    prepare_cloud(uid, gid)

    return prepare_watch(uid, gid)


def prepare_cloud(uid: int, gid: int) -> None:
    # The key the sandbox lets in. Its public half goes where the sandbox reads it.
    key_file = HOME / "sandbox" / "id_ed25519"
    if not key_file.exists():
        key_file.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "polyflow-agent", "-f", str(key_file)], check=True)
    for path in (key_file.parent, key_file, key_file.with_suffix(".pub")):
        os.chown(path, uid, gid)
    os.chmod(key_file.parent, 0o700)
    if SANDBOX_AUTH.is_dir():
        authorized = SANDBOX_AUTH / "authorized_keys"
        authorized.write_text(key_file.with_suffix(".pub").read_text())
        os.chmod(authorized, 0o644)

    profile = HOME / "profiles" / "cloud"
    if not CLOUD.exists():
        # Disconnected: the conversations stay, the key and the model go.
        for name in ("config.yaml", ".env"):
            (profile / name).unlink(missing_ok=True)
        return
    cloud = read_env(CLOUD)
    for path in (HOME / "profiles", profile):
        path.mkdir(exist_ok=True)
        os.chown(path, uid, gid)
    write_private(profile / "config.yaml", cloud_yaml(cloud["MODEL"], cloud.get("URL", ""), key_file))
    share_plugin(profile, uid, gid)
    name = CLOUD_KEY if cloud.get("URL") else "OPENROUTER_API_KEY"
    set_env(profile / ".env", {name: cloud["KEY"]}, (CLOUD_KEY, "OPENROUTER_API_KEY"))


def cloud_set(argv: list[str]) -> None:
    if not argv:
        sys.exit("which model?")
    model, url = argv[0], (argv[1] if len(argv) > 1 else "")
    key = sys.stdin.readline().strip()
    if not key:
        sys.exit("no key given")
    for value in (model, url, key):
        if any(ch.isspace() or ch in "\"'#$`\\" for ch in value):
            sys.exit("the model, the address and the key cannot hold spaces or quotes")
    write_private(CLOUD, f"MODEL={model}\nURL={url}\nKEY={key}\n")


def main(argv: list[str]) -> None:
    command = argv[0] if argv else "serve"
    if command == "login-init":
        if LOGIN.exists():
            return
        print(make_login())
    elif command == "login-new":
        print(make_login())
    elif command == "cloud-set":
        cloud_set(argv[1:])
    elif command == "cloud-off":
        CLOUD.unlink(missing_ok=True)
    elif command == "serve":
        os.environ["HERMES_DASHBOARD_SESSION_TOKEN"] = prepare()
        os.environ.update(read_env(LOGIN))
        os.execv(HERMES, [HERMES, "serve", "--host", "0.0.0.0", "--port", "9119", "--skip-build"])
    else:
        sys.exit(f"unknown command: {command}")


if __name__ == "__main__":
    main(sys.argv[1:])
