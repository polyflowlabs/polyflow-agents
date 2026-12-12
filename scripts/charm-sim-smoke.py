#!/usr/bin/env python3
"""End to end: the real device core, in the headless simulator, against the
real bridge with a fake Hermes.

Starts scripts/charm-dev-host.py, then drives charm-sim through a push-to-talk
turn, a typed turn that raises an approval, the approval, and a proactive card
posted to /charm/proposals. Fails if any step times out.

The simulator comes from polyflowlabs/charm. Check it out next to this repo
(or pass --sim, or set CHARM_SIM) and build it:

    cmake -S ../charm/sim -B ../charm/sim/build && cmake --build ../charm/sim/build -j
    uv run --with fastapi --with "uvicorn[standard]" python3 scripts/charm-sim-smoke.py [--sim PATH] [--shots DIR]

Needs fastapi and uvicorn[standard] in the running Python.
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SIM = Path(os.environ.get("CHARM_SIM") or ROOT.parent / "charm" / "sim" / "build" / "charm-sim")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for(url: str, seconds: float = 30) -> None:
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            urllib.request.urlopen(url, timeout=1).read()
            return
        except OSError:
            time.sleep(0.2)
    raise SystemExit(f"dev host did not come up at {url}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--sim", default=str(SIM))
    parser.add_argument("--shots", help="write screenshots (BMP) here")
    args = parser.parse_args()

    if not Path(args.sim).exists():
        raise SystemExit(f"{args.sim} not built; see https://github.com/polyflowlabs/charm")

    port = free_port()
    base = f"http://127.0.0.1:{port}/api/plugins/polyflow_agents_push/charm"
    host = subprocess.Popen(
        [sys.executable, str(ROOT / "scripts" / "charm-dev-host.py"), "--port", str(port)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        wait_for(f"{base}/status")

        shots = Path(args.shots).resolve() if args.shots else None
        if shots:
            shots.mkdir(parents=True, exist_ok=True)

        def shot(name: str) -> str:
            return f"shot:{shots / name}.bmp;" if shots else ""

        script = (
            "until:online;wait:300;" + shot("1-face")
            + "ptt:1200;until:thinking;" + shot("2-thinking")
            + "until:speaking;wait:300;" + shot("3-answer")
            + "until:idle;say:please delete the old builds;until:card;wait:300;" + shot("4-approval")
            + "action:0;until:speaking;wait:300;" + shot("5-approved")
            + "until:idle;raise;wait:4000;until:card;wait:300;" + shot("6-card")
            + "action:0;until:nocard;quit"
        )
        sim = subprocess.Popen(
            [args.sim, "--headless", "--url", f"ws://127.0.0.1:{port}/api/plugins/polyflow_agents_push/charm/ws",
             "--script", script],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )

        # The proactive card: posted once the device has handled the approval,
        # the way a cron triage run or another agent would.
        def post_card() -> None:
            body = json.dumps({
                "kind": "reminder",
                "urgency": "glance",
                "title": "Leave for the dentist in 20 min",
                "body": "Traffic is heavy; the 2:30 appointment is 25 min away.",
                "actions": ["done", "snooze"],
                "source": "calendar",
            }).encode()
            req = urllib.request.Request(f"{base}/proposals", body, {"content-type": "application/json"})
            print("[smoke] posted card:", json.loads(urllib.request.urlopen(req, timeout=5).read())["card"]["id"])

        posted = False
        lines = []
        assert sim.stdout
        for line in sim.stdout:
            lines.append(line)
            print(line, end="")
            if not posted and "script: raise" in line:
                post_card()
                posted = True
        code = sim.wait(timeout=120)

        status = json.loads(urllib.request.urlopen(f"{base}/status", timeout=5).read())
        log = "".join(lines)
        checks = {
            "the sim finished its script": code == 0,
            "the approval card reached the device": "[approval/now]" in log,
            "the proactive card reached the device": "[reminder/glance]" in log,
            "the bridge spoke the answers": log.count("speaking ") >= 2,
            "nothing is left open in the gate": sum(status["gate"]["open"].values()) == 0,
        }
        for name, ok in checks.items():
            print(f"  {'ok ' if ok else 'FAIL'} {name}")
        if not all(checks.values()):
            print("--- dev host ---")
            host.terminate()
            print(host.communicate(timeout=10)[0])
            return 1
        print("\ncharm sim smoke passed")
        return 0
    finally:
        if host.poll() is None:
            host.terminate()
            try:
                host.wait(timeout=10)
            except subprocess.TimeoutExpired:
                host.kill()


if __name__ == "__main__":
    os.environ.setdefault("PYTHONUNBUFFERED", "1")
    sys.exit(main())
