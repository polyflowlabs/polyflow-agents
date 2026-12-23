#!/usr/bin/env python3
"""The bundle's rules, without starting a container: `python3 host/bundle/test_bundle.py`.

Two things here must not drift: which model a machine is given, and the wiring
that keeps the store and the token private.
"""

import importlib.util
import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("fetch", HERE / "models" / "fetch.py")
fetch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fetch)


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
        out = subprocess.run(["docker", "compose", "-f", str(HERE / "compose.yml"), "config", "--format", "json"],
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

    def test_only_the_sync_holds_the_token(self) -> None:
        holders = [name for name, service in self.services.items()
                   if any(v.get("source") == "sync-state" for v in service.get("volumes") or [])]
        self.assertEqual(holders, ["sync"])

    def test_only_the_store_can_write_keys_or_read_its_own_data(self) -> None:
        for name, service in self.services.items():
            for volume in service.get("volumes") or []:
                if volume.get("source") == "keys" and name != "store":
                    self.assertTrue(volume.get("read_only"), f"{name} mounts the keys read-only")
                if volume.get("source") == "store-data":
                    self.assertEqual(name, "store")

    def test_the_door_opens_on_this_machine_only(self) -> None:
        ports = self.services["door"]["ports"]
        self.assertEqual(sorted(p["target"] for p in ports), [1933, 8080])
        self.assertTrue(all(p.get("host_ip") == "127.0.0.1" for p in ports))
        published = [name for name, service in self.services.items() if service.get("ports")]
        self.assertEqual(published, ["door"])


class Wrapper(unittest.TestCase):
    def test_the_profile_it_writes_has_no_cloud_and_no_shell(self) -> None:
        text = (HERE / "polyflow-host").read_text()
        yaml = text[text.index("<<YAML"):text.index("\nYAML\n")]
        self.assertIn("base_url: http://127.0.0.1:", yaml)
        self.assertEqual(re.findall(r"^\s+- (\w+)$", yaml, re.M), ["memory", "clarify"])
        self.assertNotIn("terminal", yaml)


if __name__ == "__main__":
    unittest.main(verbosity=1)
