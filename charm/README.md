# Charm firmware and simulator

The device side of [docs/charm.md](../docs/charm.md). The host side, the bridge
and attention gate, is in
[`host/polyflow_agents_push/charm/`](../host/polyflow_agents_push/charm).

```
charm/
  core/   portable C: the state machine (charm_app.c) and the LVGL screens
          (charm_ui.c). No platform code; everything goes through charm_hal_t.
  sim/    the device on a desktop: SDL2 window, mouse = touch, keyboard =
          buttons and IMU, laptop mic and speaker for audio.
```

The board target, ESP-IDF on the ESP32-S3, comes in a later step (milestone C1). It is the
same `core/` with a different HAL.

## Run it locally

You need a C compiler, CMake ≥ 3.16, SDL2 (`brew install sdl2` or
`apt install libsdl2-dev`) and [uv](https://docs.astral.sh/uv/). CMake fetches
LVGL 9.2, cJSON and minimp3 on the first configure.

**1. Build the simulator.**

```bash
cmake -S charm/sim -B charm/sim/build && cmake --build charm/sim/build -j
```

**2. Start a host.** This mounts the plugin's routes on a throwaway Hermes home.
By default it uses a fake Hermes, so nothing else needs to be running.

```bash
uv run --with fastapi --with "uvicorn[standard]" python3 scripts/charm-dev-host.py
```

To drive your real agents, point it at `hermes serve` instead. Use the same
credentials the app uses, and preferably a `charm` profile:

```bash
uv run --with fastapi --with "uvicorn[standard]" python3 scripts/charm-dev-host.py --hermes-url http://127.0.0.1:9119 --username you --password '…' --profile charm
```

**3. Open the device.**

```bash
charm/sim/build/charm-sim
```

| Input | Does |
|---|---|
| hold **Space**, or long-press the screen | push-to-talk (your mic, or `--mic-wav file.wav`) |
| tap the screen | show queued cards |
| **R** | raise / lower your wrist (shows `glance` cards) |
| **1** / **2** | the card's buttons |
| **Esc** | back / dismiss |
| **D** | do not disturb |
| **C** | send `--snap photo.jpg` with the next turn |
| **T** | a typed turn (`--say "…"`) |
| **Q** | quit |

**4. Push a proactive card,** as a cron triage run or another agent would:

```bash
curl -X POST localhost:8765/api/plugins/polyflow_agents_push/charm/proposals -H 'content-type: application/json' -d '{"title":"Leave for the dentist in 20 min","body":"Traffic is heavy.","urgency":"glance","actions":["done","snooze"]}'
```

`urgency: "now"` buzzes and shows immediately. `glance` waits for a raise.
`digest` waits for the digest time. The gate applies the budget, quiet hours
and dedupe. `GET …/charm/status` shows what it decided.

## Headless and scripted

`--headless` runs without a window or audio devices. `--script` drives it step
by step, which is how the screenshots and CI work:

```bash
charm/sim/build/charm-sim --headless --script "until:online;shot:face.bmp;ptt:1500;until:speaking;shot:answer.bmp;until:idle;quit"
```

| Step | Meaning |
|---|---|
| `until:online` / `idle` / `thinking` / `speaking` / `card` / `nocard` | wait (20 s at most, else exit 1) |
| `wait:<ms>` | pause |
| `ptt:<ms>` | hold push-to-talk |
| `say:<text>` | a typed turn |
| `raise` / `lower` / `dnd` / `back` / `snap` | inputs |
| `action:<0\|1\|-1>` | press a card button, or dismiss |
| `shot:<file.bmp>` | screenshot, with the round panel masked |
| `quit` | exit 0 |

## Checks

```bash
python3 scripts/charm-check.py
```

```bash
uv run --with fastapi --with httpx --with "uvicorn[standard]" python3 scripts/charm-check.py
```

```bash
uv run --with fastapi --with "uvicorn[standard]" python3 scripts/charm-sim-smoke.py --shots /tmp/charm-shots
```

The first runs the gate and triage rules with the stdlib only. The second adds
the bridge over a real WebSocket and the Hermes client against a stand-in
`hermes serve`. The third runs the simulator against the bridge end to end. CI
runs all three.

## Hooking it into your Hermes

On the machine that runs Hermes, with the plugin installed:

```bash
polyflow_agents_push charm setup --url http://127.0.0.1:9119 --username you --password '…' --profile charm
```

```bash
polyflow_agents_push charm pair my-charm --label "Wrist"
```

```bash
polyflow_agents_push charm skill
```

`setup` writes the bridge's config. `pair` prints the device token. `skill`
prints the path of the `charm-triage` skill to install on the `charm` profile
(docs/charm.md §5.1). After that, approvals from any agent also arrive as `now`
cards. Cron runs that answer in the `charm.triage` JSON become proposals instead
of phone pushes.
