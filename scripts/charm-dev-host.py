#!/usr/bin/env python3
"""Run the charm bridge locally, without installing anything into Hermes.

Mounts the plugin's real router (`host/polyflow_agents_push/dashboard/plugin_api.py`,
loaded by file path exactly as `hermes serve` loads it) on a small FastAPI app,
under the same prefix, with a throwaway Hermes home. Point the simulator at it:

    uv run --with fastapi --with "uvicorn[standard]" python3 scripts/charm-dev-host.py
    ../charm/sim/build/charm-sim --url   # polyflowlabs/charm, checked out alongside ws://127.0.0.1:8765/api/plugins/polyflow_agents_push/charm/ws

By default it answers from `FakeHermes` (scripted replies, a tone for speech).
To drive your real agent instead:

    ... charm-dev-host.py --hermes-url http://hermes.lan:9119 --token … --profile charm

Send it a card from another terminal:

    curl -s localhost:8765/api/plugins/polyflow_agents_push/charm/proposals \\
      -H 'content-type: application/json' \\
      -d '{"title":"Leave in 10 min","body":"Dentist at 3:30","urgency":"now"}'
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import logging
import os
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PLUGIN_API = REPO / "host" / "polyflow_agents_push" / "dashboard" / "plugin_api.py"
PREFIX = "/api/plugins/polyflow_agents_push"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--home", help="Hermes home to use (default: a temporary directory)")
    parser.add_argument("--device-id", default="sim", help="device id to pair")
    parser.add_argument("--device-token", default="dev-token", help="token the device presents")
    parser.add_argument("--hermes-url", help="a real hermes serve to drive instead of the fake")
    parser.add_argument("--token")
    parser.add_argument("--username")
    parser.add_argument("--password")
    parser.add_argument("--profile")
    parser.add_argument("--transcript", default="What's on my calendar today?", help="what the fake hears")
    parser.add_argument("--quiet-hours", default="", help="e.g. 22:00-07:00 (default: none, for demos)")
    args = parser.parse_args()

    try:
        import uvicorn
        from fastapi import FastAPI
    except ImportError:
        print('needs fastapi and uvicorn[standard]: uv run --with fastapi --with "uvicorn[standard]" python3 scripts/charm-dev-host.py')
        return 2

    home = Path(args.home) if args.home else Path(tempfile.mkdtemp(prefix="charm-dev-"))
    os.environ["HERMES_HOME"] = str(home)
    charm_dir = home / "polyflow_agents_push" / "charm"
    charm_dir.mkdir(parents=True, exist_ok=True)

    quiet_start, _, quiet_end = args.quiet_hours.partition("-")
    config = {
        "fake_hermes": not args.hermes_url,
        "hermes": {
            "url": args.hermes_url,
            "token": args.token,
            "username": args.username,
            "password": args.password,
            "profile": args.profile,
            "transcript": args.transcript,
        },
        "devices": {args.device_id: {"token": args.device_token, "label": "dev"}},
        "gate": {"quiet_start": quiet_start or None, "quiet_end": quiet_end or None},
    }
    (charm_dir / "config.json").write_text(json.dumps(config, indent=2))

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")

    spec = importlib.util.spec_from_file_location("polyflow_agents_push_plugin_api", PLUGIN_API)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)

    app = FastAPI(title="charm dev host")
    app.include_router(module.router, prefix=PREFIX)

    url = f"ws://{args.host}:{args.port}{PREFIX}/charm/ws"
    print(f"home:    {home}")
    print(f"hermes:  {'fake' if not args.hermes_url else args.hermes_url}")
    print(f"device:  --device-id {args.device_id} --token {args.device_token}")
    print(f"connect: {url}")

    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
