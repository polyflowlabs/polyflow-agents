#!/usr/bin/env python3
"""The bundle's rules, without starting a container: `python3 host/bundle/test_bundle.py`.

Two things here must not drift: which model a machine is given, and the wiring
that keeps the store and the mail password private.
"""

import importlib.util
import json
import os
import re
import shutil
import subprocess
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("fetch", HERE / "models" / "fetch.py")
fetch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fetch)
spec = importlib.util.spec_from_file_location("start", HERE / "agent" / "start.py")
start = importlib.util.module_from_spec(spec)
spec.loader.exec_module(start)


class Choosing(unittest.TestCase):
    def pick(self, **machine) -> str:
        return fetch.choose("auto", **{"gpu": False, "vram": 0.0, "ram": 16.0, **machine})

    def test_a_big_card_gets_the_big_model(self) -> None:
        self.assertEqual(self.pick(gpu=True, vram=16.0), "large")

    def test_a_card_is_never_filled_to_the_brim(self) -> None:
        self.assertEqual(self.pick(gpu=True, vram=14.2), "medium")
        self.assertEqual(self.pick(gpu=True, vram=9.5), "small")

    def test_a_card_of_unknown_size_gets_a_modest_model(self) -> None:
        self.assertEqual(self.pick(gpu=True, vram=0.0), "small")

    def test_the_processor_alone_stops_at_the_small_model(self) -> None:
        self.assertEqual(self.pick(ram=64.0), "small")
        self.assertEqual(self.pick(ram=8.0), "tiny")

    def test_a_named_preset_is_taken_as_asked(self) -> None:
        self.assertEqual(fetch.choose("large", gpu=False, vram=0, ram=4), "large")
        with self.assertRaises(SystemExit):
            fetch.choose("huge", gpu=False, vram=0, ram=4)

    def test_every_file_has_a_whole_checksum(self) -> None:
        for _, _, digest, ctx, _ in fetch.PRESETS.values():
            self.assertRegex(digest, r"^[0-9a-f]{64}$")
            self.assertGreaterEqual(ctx, 8192)
        self.assertRegex(fetch.EMBED[2], r"^[0-9a-f]{64}$")


@unittest.skipUnless(shutil.which("docker"), "needs docker to read the compose files")
class Wiring(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        out = subprocess.run(["docker", "compose", "-f", str(HERE / "compose.yml"), "--profile", "*", "config", "--format", "json"],
                             capture_output=True, text=True, check=True).stdout
        cls.conf = json.loads(out)
        cls.services = cls.conf["services"]

    def networks(self, name: str) -> list:
        return sorted(self.services[name].get("networks") or {})

    def test_the_private_network_has_no_way_out(self) -> None:
        self.assertTrue(self.conf["networks"]["private"].get("internal"))
        self.assertFalse(self.conf["networks"]["egress"].get("internal"))

    def test_the_models_and_the_store_are_on_it_alone(self) -> None:
        for name in ("model", "embed", "store"):
            self.assertEqual(self.networks(name), ["private"], name)
            self.assertFalse(self.services[name].get("ports"), f"{name} publishes no port of its own")

    def test_only_the_sync_holds_the_mail_password(self) -> None:
        holders = [name for name, service in self.services.items()
                   if any(v.get("source") == "sync-state" for v in service.get("volumes") or [])]
        self.assertEqual(holders, ["sync"])

    def test_the_calendar_rows_are_written_by_the_sync_and_read_by_the_agent_alone(self) -> None:
        mounts = {name: bool(v.get("read_only")) for name, service in self.services.items()
                  for v in service.get("volumes") or [] if v.get("source") == "agenda"}
        self.assertEqual(mounts, {"sync": False, "agent": True})
        # The sync owns the folder, so it has to be the first to mount it.
        self.assertIn("sync", self.services["agent"].get("depends_on") or {})
        dockerfile = (HERE / "sync" / "Dockerfile").read_text()
        self.assertIn("KNOWLEDGE_SYNC_AGENDA=/agenda/agenda.json", dockerfile)
        self.assertRegex(dockerfile, r"chown ksync:ksync /state /agenda")

    def test_only_the_store_can_write_keys_or_read_its_own_data(self) -> None:
        for name, service in self.services.items():
            for volume in service.get("volumes") or []:
                if volume.get("source") == "keys" and name != "store":
                    self.assertTrue(volume.get("read_only"), f"{name} mounts the keys read-only")
                if volume.get("source") == "store-data":
                    self.assertEqual(name, "store")

    def test_the_sandbox_is_off_the_private_network_and_holds_no_secret(self) -> None:
        self.assertEqual(self.networks("sandbox"), ["egress"])
        mounts = {v.get("source"): bool(v.get("read_only")) for v in self.services["sandbox"].get("volumes") or []}
        self.assertEqual(mounts, {"sandbox": False, "sandbox-home": False, "sandbox-auth": True})
        self.assertFalse(self.services["sandbox"].get("ports"))

    def test_only_the_cloud_step_can_write_the_provider_key(self) -> None:
        holders = {name: bool(v.get("read_only")) for name, service in self.services.items()
                   for v in service.get("volumes") or [] if v.get("source") == "cloud"}
        self.assertEqual(holders, {"agent": True, "cloud": False})
        self.assertEqual(self.services["cloud"].get("network_mode"), "none")

    def test_hermes_downloads_nothing_into_itself(self) -> None:
        self.assertEqual(self.services["agent"]["environment"].get("HERMES_DISABLE_LAZY_INSTALLS"), "1")

    def test_only_the_login_step_can_write_the_login_and_it_has_no_network(self) -> None:
        for name, service in self.services.items():
            for volume in service.get("volumes") or []:
                if volume.get("source") == "login":
                    self.assertIn(name, ("agent", "login"))
                    self.assertEqual(bool(volume.get("read_only")), name == "agent")
        self.assertEqual(self.services["login"].get("network_mode"), "none")
        self.assertEqual(self.services["login"].get("profiles"), ["setup"])

    def test_the_door_opens_the_agent_and_keeps_the_rest_to_this_machine(self) -> None:
        ports = {p["target"]: p.get("host_ip") for p in self.services["door"]["ports"]}
        self.assertEqual(sorted(ports), [1933, 8080, 9119, 9121])
        self.assertEqual((ports[1933], ports[8080]), ("127.0.0.1", "127.0.0.1"))
        published = [name for name, service in self.services.items() if service.get("ports")]
        self.assertEqual(published, ["door"])


class Agent(unittest.TestCase):
    def test_its_configuration_has_no_cloud_and_no_shell(self) -> None:
        text = start.config_yaml("qwen3-4b")
        self.assertEqual(re.findall(r"https?://\S+", text), ["http://model:8080/v1", "http://store:1933"])
        self.assertIn("  default: qwen3-4b\n", text)
        self.assertIn("  provider: openviking\n", text)
        tools = text[text.index("platform_toolsets:"):]
        self.assertEqual(re.findall(r"^  (\w+):$", tools, re.M), ["cli"])
        self.assertEqual(re.findall(r"^    - (\w+)$", tools, re.M), ["memory", "clarify", "apps", "calendar"])
        # The store's key goes in the environment file, never in this one.
        self.assertEqual(re.findall(r"api_key: (\S+)", text), ["none"])

    def test_the_private_agent_has_no_shell_settings_at_all(self) -> None:
        text = start.config_yaml("qwen3-4b")
        self.assertNotIn("terminal:", text)
        self.assertIn("allow_lazy_installs: false", text)

    def cloud(self, url: str = "") -> str:
        return start.cloud_yaml("some/model", url, Path("/opt/data/sandbox/id_ed25519"))

    def test_the_cloud_agent_runs_its_tools_in_the_sandbox(self) -> None:
        text = self.cloud()
        self.assertIn("  backend: ssh\n  ssh_host: sandbox\n", text)
        tools = re.findall(r"^    - (\w+)$", text[text.index("platform_toolsets:"):], re.M)
        self.assertEqual(tools, start.CLOUD_TOOLSETS)
        # These run inside Hermes's own container, beside the store's key.
        # "browser" runs the model's Python inside Hermes's own container, beside
        # the store's key; the others have not been shown to stay out of it.
        for local in ("browser", "vision", "delegation", "cronjob"):
            self.assertNotIn(local, tools)
        self.assertIn("computer_use", tools)
        self.assertIn("bot_desktop:\n  placement: terminal\n", text)

    def test_both_agents_can_build_apps_and_the_cloud_agent_gained_nothing_else(self) -> None:
        # The plugin's tools carry content rather than a path, which is the
        # only way either agent's work reaches the phone: the cloud agent's
        # files are in the sandbox and the private agent has no file tools.
        for text in (start.config_yaml("m"), self.cloud()):
            tools = re.findall(r"^    - (\w+)$", text[text.index("platform_toolsets:"):], re.M)
            self.assertEqual(tools.count("apps"), 1)
        self.assertEqual(
            start.CLOUD_TOOLSETS,
            ["terminal", "file", "code_execution", "computer_use", "web", "skills", "todo", "memory", "session_search", "clarify", "apps"],
        )

    def test_the_cloud_agent_is_given_the_phone_plugin_and_no_other(self) -> None:
        # Hermes loads a profile's plugins from the profile's own folder, so a
        # toolset in the cloud agent's config has no tools behind it unless
        # the plugin is there too.
        import tempfile

        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            (home / "plugins" / start.SHARED_PLUGIN).mkdir(parents=True)
            (home / "plugins" / "something_private").mkdir()
            profile = home / "profiles" / "cloud"
            profile.mkdir(parents=True)
            before = start.HOME
            start.HOME = home
            try:
                for _ in range(2):  # every start, over what the last one left
                    start.share_plugin(profile, os.getuid(), os.getgid())
            finally:
                start.HOME = before
            self.assertEqual([p.name for p in (profile / "plugins").iterdir()], ["polyflow_agents_push"])
            self.assertEqual((profile / "plugins" / "polyflow_agents_push").resolve(), (home / "plugins" / "polyflow_agents_push").resolve())

    def test_the_apps_tools_only_write_into_the_plugins_store(self) -> None:
        # What lets the cloud agent have them: the module that holds the tools
        # reaches for nothing that runs a command, opens a connection or reads
        # the knowledge store. `push` is the plugin's own notifier.
        source = (HERE.parent / "polyflow_agents_push" / "tools.py").read_text()
        imports = re.findall(r"^(?:import|from) (\S+)", source, re.M)
        self.assertEqual(sorted(set(imports)), [".", "__future__", "base64", "binascii", "json", "logging", "typing"])
        for reach in ("subprocess", "urllib", "socket", "openviking", "os.environ", "open("):
            self.assertNotIn(reach, source)

    def test_only_the_private_agent_can_hand_off_and_only_with_a_cloud_agent(self) -> None:
        def listed(text: str) -> list:
            return re.findall(r"^    - (\w+)$", text[text.index("platform_toolsets:"):], re.M)

        # No cloud agent connected: nothing to hand to, so no tool.
        self.assertNotIn("handoff", listed(start.config_yaml("m")))
        self.assertEqual(listed(start.config_yaml("m", handoff=True)), ["memory", "clarify", "apps", "calendar", "handoff"])
        # The cloud agent could only hand a task to itself, and is given nothing it is not named.
        for text in (self.cloud(), self.cloud("https://llm.example.com/v1")):
            self.assertNotIn("handoff", listed(text))
        self.assertNotIn("handoff", start.CLOUD_TOOLSETS)

    def test_the_cloud_agent_is_never_given_the_calendar(self) -> None:
        self.assertNotIn("calendar", start.CLOUD_TOOLSETS)
        tools = self.cloud().split("platform_toolsets:")[1]
        self.assertNotIn("calendar", re.findall(r"^    - (\w+)$", tools, re.M))
        # Named as known for it all the same, or Hermes would turn it on by itself.
        self.assertIn("    - calendar\n", self.cloud().split("platform_toolsets:")[0])
        # Leaving a plugin's toolset out of a list is not enough: Hermes turns
        # one on unless it is also named as known for the platform.
        for text in (start.config_yaml("m"), start.config_yaml("m", handoff=True), self.cloud()):
            known = text[text.index("known_plugin_toolsets:"):text.index("platform_toolsets:")]
            self.assertEqual(re.findall(r"^  (\w+):$", known, re.M), start.PLATFORMS)
            self.assertEqual(re.findall(r"^    - (\w+)$", known, re.M), ["apps", "handoff", "calendar"])
        # Whether there is a cloud agent is read at every start, from the same file the cloud profile is.
        source = (HERE / "agent" / "start.py").read_text()
        self.assertIn("config_yaml(model, handoff=CLOUD.exists())", source)

    def test_a_hand_off_is_given_time_to_be_read_and_done(self) -> None:
        # Hermes ends a tool call after seven minutes unless told; the wait
        # for the person and the cloud agent's work are longer together.
        import sys

        sys.path.insert(0, str(HERE.parent))
        try:
            from polyflow_agents_push import handoff
        finally:
            sys.path.pop(0)
        self.assertNotIn("timeouts:", start.config_yaml("m"))
        text = start.config_yaml("m", handoff=True)
        seconds = [int(value) for value in re.findall(r"^    (?:sequential_call|concurrent_batch): (\d+)$", text, re.M)]
        self.assertEqual(len(seconds), 2)
        for value in seconds:
            self.assertGreater(value, handoff.APPROVAL_SECONDS + handoff.CLOUD_SECONDS)
        self.assertNotIn("timeouts:", self.cloud())

    def test_the_cloud_agents_turn_starts_without_this_agents_secrets(self) -> None:
        import sys
        import tempfile

        sys.path.insert(0, str(HERE.parent))
        try:
            from polyflow_agents_push import handoff
        finally:
            sys.path.pop(0)
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            # What `prepare` writes for the private agent, and one line Hermes might add.
            (home / ".env").write_text("OPENVIKING_API_KEY=k\nOPENVIKING_ENDPOINT=http://store:1933\nADDED_BY_HERMES=1\n")
            env = handoff.cloud_environment(
                {
                    "PATH": "/usr/bin",
                    "LANG": "C.UTF-8",
                    "OPENVIKING_API_KEY": "k",
                    "OPENVIKING_ENDPOINT": "http://store:1933",
                    "ADDED_BY_HERMES": "1",
                    "HERMES_DASHBOARD_SESSION_TOKEN": "t",
                    "HERMES_DASHBOARD_BASIC_AUTH_SECRET": "s",
                    "HERMES_SESSION_ID": "20260101_000000_abcdef",
                    "HERMES_TUI_GATEWAY_URL": "ws://elsewhere",
                    "SOME_API_KEY": "x",
                    "HERMES_HOME": "/somewhere/else",
                },
                home,
            )
        self.assertEqual(env, {"PATH": "/usr/bin", "LANG": "C.UTF-8", "HERMES_HOME": str(home)})

    def test_the_cloud_agent_knows_nothing_of_the_store(self) -> None:
        for text in (self.cloud(), self.cloud("https://llm.example.com/v1")):
            self.assertNotIn("store", text.replace("the store", ""))
            self.assertNotIn("openviking", text)
            self.assertNotIn("memory:", text)

    def test_a_provider_key_is_named_never_written_in_the_configuration(self) -> None:
        self.assertNotIn("api_key", self.cloud())
        self.assertIn("  api_key: ${POLYFLOW_CLOUD_KEY}\n", self.cloud("https://llm.example.com/v1"))

    def test_it_will_not_start_without_a_login(self) -> None:
        self.assertFalse(start.LOGIN.exists())
        with self.assertRaises(SystemExit):
            start.prepare()


class Wrapper(unittest.TestCase):
    def test_the_profile_it_writes_has_no_cloud_and_no_shell(self) -> None:
        text = (HERE / "polyflow-host").read_text()
        yaml = text[text.index("<<YAML"):text.index("\nYAML\n")]
        self.assertIn("base_url: http://127.0.0.1:", yaml)
        self.assertEqual(re.findall(r"^\s+- (\w+)$", yaml, re.M), ["memory", "clarify"])
        self.assertNotIn("terminal", yaml)

    def test_speech_is_made_and_understood_here_for_both_agents(self) -> None:
        for yaml in (start.config_yaml("m"), start.cloud_yaml("m", "", "/k")):
            self.assertIn("tts:\n  provider: piper\n", yaml)
            self.assertIn("stt:\n  provider: local\n", yaml)

    def test_speech_uses_a_voice_that_may_be_passed_on(self) -> None:
        # Piper's default voice, lessac, is licensed for research only.
        for name in ("agent/Dockerfile", "agent/start.py"):
            text = (HERE / name).read_text()
            self.assertIn("en_US-ljspeech-medium", text)
            self.assertNotIn("lessac-", text)


class Images(unittest.TestCase):
    """What the bundle builds is what is published, under the names it downloads."""

    def test_every_built_service_is_published_under_the_name_it_is_pulled_by(self) -> None:
        compose = (HERE / "compose.yml").read_text()
        built = set()
        for name, body in re.findall(r"^  (\w+):\n((?:    .*\n|\n)+)", compose, re.M):
            if re.search(r"^    build:", body, re.M):
                built.add(name)
                wanted = "image: ${POLYFLOW_IMAGES:-ghcr.io/polyflowlabs/polyflow-host}-%s:${POLYFLOW_VERSION:-latest}" % name
                self.assertIn(wanted, body, name)
        workflow = (HERE.parent.parent / ".github" / "workflows" / "host-images.yml").read_text()
        rows = dict(re.findall(r"- \{ name: (\w+), context: \S+, file: (\S+) \}", workflow))
        self.assertEqual(set(rows), built)
        # The job that joins the two processors' builds names the images again.
        self.assertEqual(set(re.search(r"for image in ([\w ]+); do", workflow).group(1).split()), built)
        for file in rows.values():
            self.assertTrue((HERE.parent.parent / file).is_file(), file)
        wrapper = (HERE / "polyflow-host").read_text()
        self.assertEqual(set(re.search(r"^ours=\(([^)]*)\)", wrapper, re.M).group(1).split()), built)


class Installer(unittest.TestCase):
    """The one-line install: the files the bundle runs from, and nothing kept from being yours."""

    script = HERE.parent / "install.sh"

    def install(self, home: Path, source: str = "", **env: str) -> subprocess.CompletedProcess:
        import os
        settings = {"POLYFLOW_HOME": str(home), "POLYFLOW_NO_START": "1", "POLYFLOW_SOURCE": source or HERE.as_uri(), **env}
        return subprocess.run(["sh", str(self.script)], env={**os.environ, **settings}, capture_output=True, text=True)

    def test_it_brings_every_file_the_bundle_reads_from_its_folder(self) -> None:
        listed = set(re.search(r'^    files="([^"]+)"', self.script.read_text(), re.M).group(1).split())
        needed = {"polyflow-host", "compose.yml", "compose.gpu.yml"}
        needed |= set(re.findall(r"^      - \./(\S+?):", (HERE / "compose.yml").read_text(), re.M))
        self.assertLessEqual(needed, listed)
        for name in listed:
            self.assertTrue((HERE / name).is_file(), name)

    def test_it_installs_updates_and_leaves_settings_alone(self) -> None:
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder) / "host"
            done = self.install(home)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertTrue((home / "polyflow-host").stat().st_mode & 0o100)
            self.assertEqual((home / "door" / "nginx.conf").read_text(), (HERE / "door" / "nginx.conf").read_text())
            (home / ".env").write_text("POLYFLOW_AGENT_PORT=9120\nPOLYFLOW_VERSION=1.0\n")
            (home / "compose.yml").write_text("old")
            self.assertEqual(self.install(home, POLYFLOW_VERSION="1.2").returncode, 0)
            self.assertEqual((home / ".env").read_text(), "POLYFLOW_AGENT_PORT=9120\nPOLYFLOW_VERSION=1.2\n")
            self.assertEqual((home / "compose.yml").read_text(), (HERE / "compose.yml").read_text())

    def test_a_failed_download_changes_nothing(self) -> None:
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder) / "host"
            self.install(home)
            (home / "compose.yml").write_text("mine")
            failed = self.install(home, source="file:///nowhere")
            self.assertNotEqual(failed.returncode, 0)
            self.assertEqual((home / "compose.yml").read_text(), "mine")
            self.assertFalse((Path(folder) / "other").exists())

    def test_a_folder_without_the_repository_does_not_try_to_build(self) -> None:
        wrapper = (HERE / "polyflow-host").read_text()
        self.assertEqual(wrapper.count('[ -f "$here/agent/Dockerfile" ] ||'), 2)


class WatchDoor(unittest.TestCase):
    """The one request a watch may make, and nothing else."""

    @classmethod
    def setUpClass(cls) -> None:
        spec = importlib.util.spec_from_file_location("watch_door", HERE / "agent" / "watch_door.py")
        cls.door = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.door)

    def ask(self, target: str, method: str = "GET", **changed: str) -> bytes:
        headers = {
            "Host": "host:9121",
            "Upgrade": "websocket",
            "Connection": "Upgrade",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
            **changed,
        }
        lines = [f"{method} {target} HTTP/1.1"] + [f"{name}: {value}" for name, value in headers.items()]
        return "\r\n".join(lines).encode()

    def test_the_watch_socket_opens(self) -> None:
        self.assertEqual(self.door.upgrade(self.ask(self.door.ROUTE)), "dGhlIHNhbXBsZSBub25jZQ==")

    def test_no_other_route_or_request_passes(self) -> None:
        route = self.door.ROUTE
        for request in (
            self.ask("/api/ws"),
            self.ask("/api/sessions"),
            self.ask(route + "/../../../ws"),
            self.ask(route.replace("/charm/ws", "/charm/status")),
            self.ask(route, method="POST"),
            self.ask(route, Upgrade="h2c"),
            self.ask(route, **{"Sec-WebSocket-Key": "short"}),
            self.ask(route, **{"Sec-WebSocket-Key": "x\r\nX-Injected: 1"}),
            b"",
            b"\xff\xfe",
        ):
            self.assertIsNone(self.door.upgrade(request), request)

    def test_what_goes_to_hermes_is_written_here(self) -> None:
        # The caller's own token, headers and query never reach Hermes.
        asked = self.ask(self.door.ROUTE + "?token=theirs&profile=cloud", Origin="http://elsewhere", Cookie="a=b")
        sent = self.door.request(self.door.upgrade(asked), "ours").decode()
        self.assertTrue(sent.startswith(f"GET {self.door.ROUTE}?token=ours HTTP/1.1\r\n"))
        for theirs in ("theirs", "profile", "Origin", "Cookie", "elsewhere"):
            self.assertNotIn(theirs, sent)


class Pairing(unittest.TestCase):
    """A phone's code works once, for a while, and its token only while it stays paired."""

    def setUp(self) -> None:
        import os
        import sys
        import tempfile
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.old_home = os.environ.get("HERMES_HOME")
        os.environ["HERMES_HOME"] = self.folder.name
        self.addCleanup(lambda: os.environ.pop("HERMES_HOME") if self.old_home is None else os.environ.__setitem__("HERMES_HOME", self.old_home))
        sys.path.insert(0, str(HERE.parent))
        self.addCleanup(lambda: sys.path.remove(str(HERE.parent)))
        from polyflow_agents_push import pairing
        self.pairing = pairing
        spec = importlib.util.spec_from_file_location("watch_door", HERE / "agent" / "watch_door.py")
        self.door = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.door)
        self.door.PLUGINS = str(HERE.parent)

    def test_a_code_becomes_a_token_once(self) -> None:
        code = self.pairing.new_code("Drew's phone")
        phone = self.pairing.redeem(code, "ignored: the host named it")
        self.assertEqual(self.pairing.verify(phone["token"]), phone["id"])
        self.assertIsNone(self.pairing.redeem(code))
        self.assertEqual([(p["id"], p["label"]) for p in self.pairing.phones()], [(phone["id"], "Drew's phone")])

    def test_wrong_old_and_empty_codes_are_refused(self) -> None:
        code = self.pairing.new_code(now=1000)
        for bad in ("", "nope", code + "x", None, 5):
            self.assertIsNone(self.pairing.redeem(bad, now=1001))
        self.assertIsNone(self.pairing.redeem(code, now=1000 + self.pairing.CODE_SECONDS + 1))
        self.assertEqual(self.pairing.phones(), [])

    def test_a_forgotten_phone_is_turned_away_and_others_are_not(self) -> None:
        first = self.pairing.redeem(self.pairing.new_code(), "one")
        second = self.pairing.redeem(self.pairing.new_code(), "two")
        self.assertTrue(self.pairing.forget(first["id"]))
        self.assertIsNone(self.pairing.verify(first["token"]))
        self.assertEqual(self.pairing.verify(second["token"]), second["id"])
        self.assertFalse(self.pairing.forget(first["id"]))
        for bad in ("", "x", None):
            self.assertIsNone(self.pairing.verify(bad))

    def test_nothing_kept_could_sign_in(self) -> None:
        code = self.pairing.new_code()
        phone = self.pairing.redeem(code)
        waiting = self.pairing.new_code()
        kept = self.pairing.path().read_text()
        for secret in (code, phone["token"], waiting):
            self.assertNotIn(secret, kept)
        self.assertEqual(self.pairing.path().stat().st_mode & 0o777, 0o600)

    def test_waiting_codes_are_few(self) -> None:
        codes = [self.pairing.new_code(now=1000 + n) for n in range(self.pairing.MAX_CODES + 3)]
        self.assertIsNone(self.pairing.redeem(codes[0], now=2000 - 900))
        self.assertIsNotNone(self.pairing.redeem(codes[-1], now=1100))

    def test_the_door_trades_a_code_and_nothing_else_is_a_pairing_request(self) -> None:
        def head(line: str, length: str = "20") -> bytes:
            return f"{line}\r\nHost: h\r\nContent-Length: {length}".encode()
        self.assertEqual(self.door.pairing_length(head("POST /pair HTTP/1.1")), 20)
        for other in (head("GET /pair HTTP/1.1"), head("POST /pair/x HTTP/1.1"), head("POST /api/sessions HTTP/1.1"),
                      head("POST /pair HTTP/1.1", "0"), head("POST /pair HTTP/1.1", "99999"), head("POST /pair HTTP/1.1", "abc"), b""):
            self.assertIsNone(self.door.pairing_length(other), other)
        code = self.pairing.new_code()
        good = self.door.pair(json.dumps({"code": code, "name": "phone"}).encode())
        self.assertTrue(good.startswith(b"HTTP/1.1 200 OK"))
        token = json.loads(good.split(b"\r\n\r\n", 1)[1])["token"]
        self.assertIsNotNone(self.pairing.verify(token))
        self.assertTrue(self.door.pair(json.dumps({"code": code}).encode()).startswith(b"HTTP/1.1 403"))
        for bad in (b"", b"[]", b"{}", b'"x"', b"\xff"):
            self.assertTrue(self.door.pair(bad).startswith(b"HTTP/1.1 400"), bad)


if __name__ == "__main__":
    unittest.main(verbosity=1)
