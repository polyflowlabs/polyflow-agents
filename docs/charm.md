# Charm — a wearable front end for the same agents

**Status:** the software runs in a simulator; no hardware yet. The bridge,
attention gate, triage parsing and Hermes client are in
`host/polyflow_agents_push/charm/`. The device code (the portable core, a
desktop simulator and an Android build for LTE watches) lives in its own repo,
[polyflowlabs/charm](https://github.com/polyflowlabs/charm), whose README shows
how to run it locally against this bridge. The ESP32-S3 board target waits for the prototype boards. This doc describes a second front end
for the Hermes stack the app already uses: a **dedicated device of our own
design**, with its own cellular, a camera and haptics. It is prototyped first
on off-the-shelf ESP32-S3 boards. It also describes the host-side work that
makes the device proactive rather than only something you talk to.

It reuses the backend and the host plugin, and it adds two things: firmware for
the device, and a **charm** face in `host/polyflow_agents_push/`. The firmware
does not speak Hermes. The plugin translates.

---

## 1. What "like the Muse Charm" means

The reference points are Meta's Muse Charm (a $299 keychain device for the Muse
agent that went on sale in December 2026) and Anthropic's Claude Duet (an
always-on agent that monitors connected accounts). Read past the marketing and
they share three behaviours. None of the three needs a microphone that is always
on:

1. **Work happens without you.** The agent runs research, monitoring and
   scheduling in the background, then reports back when there is something to
   report. Duet does this by *polling* connected accounts every few hours, not
   by listening.
2. **It picks the moment.** Muse surfaces a reminder or a cue when it is
   relevant, without a wake word. That judgement is the product: most of what
   an agent could say should not interrupt anyone.
3. **It asks before it acts.** Sensitive actions such as sending or paying wait
   for approval. Hermes has this already (`approval.request`), and it is the
   interaction a wrist or pocket device suits best: one question, two buttons.

Talking to it is push-to-talk on both products (Muse has a side button). That
matches what Hermes can back today (architecture §7.9).

**So the goal:** a glanceable device that (a) takes a held-button voice turn,
(b) shows the agent's answer and speaks it, (c) answers approvals with a tap,
and (d) receives a small number of well-timed, agent-initiated cards.

### Non-goals (v1)

- Always-on listening or ambient transcription (see §7).
- Running any model on the device beyond wake-word detection (§7).
- Video. The camera takes stills for the agent to look at.
- Chat history, settings or agent management. The phone app keeps those.

---

## 2. The hardware

A dedicated device with its own cellular connection and a camera does not exist
off the shelf at charm size: the ready-made ESP32 cellular boards are 5–11 cm
long, and the small Android options are phones or watches. So it is our own
board, reached in three steps: prototype on dev boards, build a rev A board,
then shrink it.

### 2.1 Choices that drive the rest

| Decision | Choice | Why |
|---|---|---|
| MCU | **ESP32-S3** with 8 MB PSRAM. On our own board, the **ESP32-S3-PICO-1-N8R8** (7 × 7 mm, flash and PSRAM in the package) | ESP-SR, LVGL, the camera driver and MicroLink (Tailscale) all target it. MicroLink needs PSRAM |
| Cellular | **LTE Cat-1 bis, SIMCom SIM7670G / A7670** | MicroLink's cellular support covers the SIM7600 and SIM7670 families only. The smaller LTE-M parts (Nordic nRF91M1, about 12 × 11 mm; Murata Cat-M1, about 11 × 11 mm) would need a Tailscale path of our own (§8) |
| Off-home reachability | **MicroLink**, a third-party Tailscale client for ESP-IDF, over Wi-Fi at home and over cellular PPP away from it | Keeps `hermes serve` off the public internet (architecture §5.1) |
| Display | The same **1.75" 466 × 466 AMOLED (CO5300, CST9217 touch)** as the Waveshare dev board | The firmware written on the dev board carries over unchanged |
| Camera | A small **DVP module** (OV2640 for size, OV5640 for autofocus) through `esp32-camera` | It produces JPEG in hardware. A still goes to the agent as an image attachment |
| Haptics | **DRV2605L + a small LRA** | Fixes the dev board's biggest gap: a proactive device that can only chime is a device you mute |
| Talk button | A physical side button | Push-to-talk without looking, the same as the Muse Charm |

### 2.2 Prototype stack (now)

Two boards, because no single dev board has everything. The firmware is one
codebase with a board config per target.

| Board | Gives us | Use it for |
|---|---|---|
| **Waveshare ESP32-S3-Touch-AMOLED-1.75** | The final display, touch, dual mics, speaker, IMU, RTC, PMIC | UI, push-to-talk, the bridge protocol, power baseline (milestones C1–C4) |
| **LILYGO T-SIM7670G-S3** | ESP32-S3 + SIM7670G, with a MicroLink board preset | Cellular plus Tailscale bring-up, the Wi-Fi ↔ LTE handover, LTE power measurement (H0) |
| An OV2640/OV5640 module on any ESP32-S3 board with a camera connector (the Waveshare ESP32-S3-A7670E-4G ships with an OV5640) | Camera | Capture → JPEG → image attachment, and settling the camera's pin budget (H0) |

From the dev board's specs, so **verify the audio parts against its schematic
before writing drivers**:

| Part | What it is | What we use it for |
|---|---|---|
| ESP32-S3R8 | 2× Xtensa LX7 @ 240 MHz, Wi-Fi 4 + BLE 5, vector instructions | Everything. ESP-SR wake word runs on it |
| 8 MB PSRAM / 16 MB flash | | LVGL frame buffers, audio ring buffers, TTS clip, MicroLink buffers |
| 1.75" AMOLED, 466 × 466, CO5300 over QSPI | Round, true black | Cards, avatar, waveform. Black pixels are off, so a mostly black UI saves power |
| CST9217 touch (I²C, 2-point) | | Tap, long-press-to-talk, swipe to dismiss |
| Dual microphone array (likely an ES7210 ADC) | Two mics, so beamforming and noise suppression are possible | Push-to-talk capture; ESP-SR AFE |
| Speaker output (likely an ES8311 codec) | Small speaker | TTS replies, chimes |
| QMI8658 6-axis IMU | | **"Raised / picked up"** = the glance signal (§5.4) |
| PCF85063 RTC | | Wall clock while asleep; quiet hours |
| AXP2101 PMIC | Battery charge and fuel gauge | Battery %, charging state. The "No BAT" listing means you supply the LiPo |

### 2.3 Rev A board (after the prototypes)

A two-board stack in KiCad, assembled by JLCPCB or PCBWay: a **main board**
(PICO-1, SIM7670G, PMIC, audio, IMU, haptics, SIM) and the **display** on its
own FPC. Rev A is allowed to be thick. Rev B is where it shrinks.

| Block | Part (starting point) | Note |
|---|---|---|
| MCU | ESP32-S3-PICO-1-N8R8 | Its pins are the tightest budget on the board. The QSPI display, I²S audio, the camera's DVP bus, the modem UART and I²C all compete for them. Do a pin map before layout |
| Cellular | SIM7670G (or A7670) + nano-SIM, or a soldered MFF2 SIM | An IoT data SIM from an MVNO. MicroLink was tested on Soracom |
| LTE antenna | Flex (FPC) antenna along the case wall, or a chip antenna on a ground-plane clearance | **The hardest part of the build** (§2.4) |
| GNSS | The A7670 variant has it; the SIM7670G may need its own antenna | Optional. Useful for "leave by" proactive items |
| Power | LiPo, around 500–1000 mAh, a charger with a fuel gauge, and a **modem rail that delivers ~2 A peaks** (MicroLink's own requirement) with bulk capacitance | The ESP's 3V3 rail cannot feed the modem |
| Audio | Two PDM MEMS mics straight into the S3, plus an I²S class-D amp and a micro speaker. Or keep the dev board's codecs | PDM mics remove a codec and its pins |
| Camera | OV2640 or OV5640 on an FPC | Placed for a lanyard or pocket-clip view |
| Sensors | IMU with wrist and any-motion interrupts (QMI8658 or BMI270), RTC | The IMU's interrupt wakes the S3 |
| Haptics | DRV2605L + LRA | |
| I/O | USB-C (charging, flashing, console), side button, a reset/boot pad | |

### 2.4 The hard parts, honestly

1. **The LTE antenna.** US LTE uses low bands around 700 MHz. They want more
   antenna length and ground plane than a 4 cm puck easily has, and a metal
   case kills them. Plan for a plastic (or partly plastic) enclosure, a flex
   antenna, and a cheap NanoVNA to tune it. A good antenna is what makes or
   breaks battery life too, because a weak signal makes the modem transmit
   harder.
2. **Power.** Cat-1 draws far more than Wi-Fi when active. The device should be
   on Wi-Fi whenever it is home, and keep the modem in sleep (PSM/eDRX) between
   uses when it is not.
3. **Certification.** A pre-certified modem module is what makes a personal
   device reasonable to build. Selling one is a different project (FCC, carrier
   approval).

### Firmware stack

**ESP-IDF + LVGL 9 + ESP-SR**, in C. Not Arduino and not ESPHome:

- Waveshare's own LVGL examples for this board are ESP-IDF, and the CO5300 and
  CST9217 drivers are in the Espressif component registry.
- ESP-SR (WakeNet, plus the AFE for AEC and noise suppression) is an ESP-IDF
  component and is the reason to use an S3 at all.
- `esp_websocket_client`, `esp_http_client` and `esp_audio_codec` (MP3/AAC
  decode for the TTS reply) are first-party components.

Add `esp32-camera`, the DRV2605 driver and MicroLink to that list.

It lives in [polyflowlabs/charm](https://github.com/polyflowlabs/charm), next to
the simulator and the Android build. The device and the plugin share a
contract, and drift between them stays invisible until something silently stops
arriving. So that repo's CI checks this one out and runs the simulator against
the real bridge on every change (`scripts/charm-sim-smoke.py`).

---

## 3. Architecture

```
 ┌───────────── Charm (ESP32-S3) ──────────────┐
 │ LVGL UI · PTT capture · TTS playback · IMU  │
 │ tiny protocol, no Hermes types              │
 └──────────────────┬──────────────────────────┘
                    │ one WebSocket, LAN / tailnet
                    │ /api/plugins/polyflow_agents_push/charm/ws
 ┌──────────────────▼──────────────────────────┐   ┌───────────────────┐
 │ hermes serve  (one process, one port)       │   │ messaging gateway │
 │                                             │   │  cron → deliver=  │
 │  polyflow_agents_push plugin                │◄──┤  polyflow_agents_ │
 │   ├─ hooks        (exists)                  │   │  push  (exists)   │
 │   ├─ artifacts    (exists)                  │   └───────────────────┘
 │   ├─ devices      (exists; + kind "charm")  │
 │   └─ charm  ★ new: bridge + attention gate  │
 │                                             │
 │  /api/ws · /api/audio/* · /api/cron/*       │
 │  profiles: default · …  · "charm" ★ new     │
 └─────────────────────────────────────────────┘
          ▲
          │ unchanged
     Polyflow app (phone)
```

### 3.1 Why a bridge instead of the device speaking `/api/ws`

The phone app speaks Hermes's JSON-RPC gateway directly because it can **vendor
the upstream TypeScript client and diff it on every sync** (architecture §9).
Firmware cannot do that, and four things follow:

1. **Drift.** A C port of the gateway protocol breaks on the next Hermes change,
   on a device you have to reflash. Translating in Python on the host means a
   Hermes upgrade is a plugin fix that `install --force` deploys.
2. **The stream is the wrong shape.** `message.delta` token streaming,
   `tool.progress` and `reasoning.delta` are right for a chat transcript and
   wasted on a 466 px circle that shows a sentence. The bridge sends the device
   the *settled* thing: a reply, a card, a question.
3. **Audio.** `/api/audio/transcribe` takes a base64 data URL and `/speak`
   returns one (`AudioSpeakResponse.data_url`, plus `mime_type`). Holding a
   whole clip as base64 in RAM on a microcontroller is avoidable when the bridge
   can stream raw PCM up and the decoded reply down.
4. **Proactivity needs a host-side home anyway** (§5). The attention gate,
   dedupe, quiet hours and the glance queue have to live somewhere that is up
   when the device is asleep.

Cost: the plugin grows a fourth face. It mounts on the same port, behind the
same `auth_middleware` (see `dashboard/plugin_api.py`), so there is still no
second endpoint and no second secret.

### 3.2 Auth

The charm holds a credential the same way the app does, provisioned once over
BLE or a captive-portal setup page and stored in NVS (encrypted with
flash encryption on). It reaches the host over the tailnet: through MicroLink
over Wi-Fi at home and over cellular PPP away from it. The tailnet IP is the
same either way, so the bridge never knows which link carried the frame. Token mode is simplest for a device with no keyboard.
**Open question:** does `auth_middleware` guard WebSocket upgrades on plugin
routes, and does it accept a bearer header on the upgrade? If not, fall back to
`/api/auth/ws-ticket` (what the app uses for `/api/ws`), or to HTTP long-poll
for the down channel (§8).

---

## 4. The device protocol

JSON text frames for control, binary frames for audio. Versioned from the
first frame. The device never sees a Hermes type. Protocol 2 adds expanded
responses; the bridge also accepts protocol 1 devices with their original
caption and speech behavior. Update the bridge before updating a device.

**Device → bridge**

| Frame | When |
|---|---|
| `hello {v, device_id, fw, battery, charging, say_parts?, camera?}` | On connect. `say_parts: true` says it can play a reply's speech as several clips, one after the other. `camera: true` says it can take a photo when the agent asks to see something. The bridge registers it in `devices.py` as `kind: "charm"` |
| `state {raised, charging, battery, dnd}` | On change. `raised` comes from the IMU (§5.4) |
| `ptt.start {sample_rate: 16000, channels: 1}` then binary PCM, then `ptt.end` | Held talk |
| `ptt.cancel` | Released too early, or swiped away |
| `card.action {card_id, action}` | Tap on a card button (`approve`, `deny`, `more`, `done`, `snooze`) |
| `card.seen {card_ids}` | Cards actually shown on a raised, lit screen. This feeds the gate |
| `voice.set {voice}` | The wearer chose a voice from the ones `welcome` offered; `""` is the host's own. The bridge keeps it with the device, answers `voice`, and says a sample line in it |
| `snap.start {card_id?}` then binary JPEG, then `snap.end` | A camera still. The bridge queues it as an image attachment on the next turn, so "what is this?" plus a photo is one turn |

**Bridge → device**

| Frame | Meaning |
|---|---|
| `turn {state: listening\|thinking\|speaking\|done\|error, text?, full_text?, widget?, look?}` | Drives the avatar and caption; `full_text` contains the expanded reply. `look: true`, only to a device that said `camera`, means the agent asked to see something (`"look": true` in its reply): the device opens its camera, and the photo it takes comes back as the next turn. `widget` is drawn in place of the caption: `{kind: weather, temp, condition, high?, low?, place?}` with `condition` one of clear, cloudy, rain, snow, storm, fog, or `{kind: stat, value, label?}`. A device that does not know a widget ignores it |
| `say.start {mime, bytes, part}`, binary chunks, `say.end {more}` | TTS of the reply. MP3, which `esp_audio_codec` decodes. To a device that said `say_parts`, a reply is sent sentence by sentence: the first sentence is one clip, so it is heard as soon as it is synthesized, and the rest follow in runs of whole sentences. `part` counts from 0; a clip with `part` 0 (or none) cuts off whatever is playing, a later one plays after it. `more: true` on `say.end` says another part is coming; `turn {state: done}` ends the speech whatever the last `more` said |
| `card {id, urgency, title, body, actions[], expires_at, source}` | A proactive item or an approval (§5) |
| `welcome {v, device_id, server_time, accent, voices[], voice, models[], model}` | The answer to `hello`. `voices` is what the wearer may choose between, each `{id, name}`, empty when the host has no speech service of its own; `voice` is this device's choice, `""` for the host's own. `models` and `model` are the same for the model that answers (§4.3) |
| `voice {voice}` | The choice as it now stands, after a `voice.set`: the new one, or the old one if that voice is not on offer |
| `card.revoke {id}` | Resolved elsewhere (for example on the phone) or expired. Mirrors the data-only `resolved` push the app already gets |

### 4.2 Voices

Hermes speaks in one voice per profile, set under `tts:` in that profile's
config, and `/api/audio/speak` takes no voice. So a device that has chosen a
voice is spoken to by the host's own speech service directly
(`charm/voices.py`): Kokoro behind a small local server, `POST
/speak?voice=<id>` with the text as the body and MP3 back, at
`http://127.0.0.1:8880` unless `config.json` says otherwise (`"voices":
{"url": …}`). The bridge offers a short curated list of what that service
has. The choice is per device, kept beside its token in `config.json`. A
device that has not chosen, a host without the service, and any failure of it
all fall back to Hermes's voice. The additions are optional fields and
frames, so the protocol version is unchanged: an older device ignores them.

A second service may be offered beside it for voices that sound more natural
and cost more to make: Orpheus, whose model runs only a little faster than
speech. Its voices have ids beginning `orpheus-`. Nothing waits for a whole
sentence of it: `POST /stream?voice=<name>` (at `http://127.0.0.1:8881`, or
`"voices": {"stream_url": …}`) answers with raw 16-bit mono sound at 24 kHz
as it is made, with the silence before the first word and after the last
already removed. The bridge sends that on as short WAV clips, the first
about half a second and the rest as they arrive, over the same `say.start` / `say.end {more}` frames as speech in
parts, so the device plays them end to end and needs to know nothing new. It
is used only for a device that said `say_parts`. The text goes to it in
long runs of whole sentences, not first sentence first, since each new run
costs a pause while the model starts again. If the stream breaks off
mid-sentence the bridge closes the speech with a moment of silence marked as
the last part, and does not say the sentence again in another voice.

### 4.3 Models

A device talks in one Hermes session of its own (`charm:<device id>`), and
that session can be moved to another model the way a chat in the app can:
`config.set` with `key: "model"`, the argument `/model` takes as its value
(`<model> --provider <slug>`), and the session's id, without which the call
would rewrite the profile's default. The bridge (`charm/models.py`) offers up
to eight in `welcome`, each `{id, name}`: `config.json`'s `"models"` when it
has one (`[{"model": …, "provider": …, "name": …}]`), and otherwise the
models of the provider the profile is on. `id` is that `/model` argument, and
`name` the last part of the model's name, cut to fit.

| Frame | Direction | Meaning |
|---|---|---|
| `model.set {model}` | device → bridge | Move this device's conversation to the model with this `id`; `""` goes back to the host's own |
| `model {model, error?}` | bridge → device | The model the conversation is on now. With `error` (a few words to show), the host would not switch, for example because the model needs confirming, and `model` is the one it was on before |

The choice is per device, kept beside its token in `config.json`. A session
opened afresh starts on the profile's model, so the bridge puts the choice
back each time it resumes or creates the device's session. These are
optional fields and frames: an older device ignores them.

### 4.4 Keeping the conversation small

Everything in a session is sent to the model again with every later turn, so
the bridge (`charm/context.py`) keeps two things out of it:

- **Repeated instructions.** How to reply (the JSON object, widgets, watches)
  is given in full on a session's first turn, and as a one-line reminder
  after that. It is given in full again after a reply that was not in that
  form, and every 20 turns, since Hermes compresses a long session.
- **Old conversations.** After four hours without a turn (`config.json`
  `"fresh_after_hours"`; 0 for never) the next one starts a new session. The
  old one stays in Hermes's history, and what Hermes keeps in its memory
  carries over. The device's model choice is put back (§4.3).

### 4.1 A voice turn, end to end

1. Long-press. The device sends `ptt.start` and streams 16 kHz mono PCM while
   the finger is down. It shows a waveform.
2. On `ptt.end` the bridge wraps the PCM as WAV and calls
   `/api/audio/transcribe` in-process, then shows the transcript
   (`turn {thinking, text}`).
3. It submits that text as a turn on the charm's own session, on the **charm
   profile** (§5.1), through the same in-process gateway the app's turns use.
   An approval raised mid-turn becomes a `card` with `urgency: now`.
4. The model returns a conversational short answer and a complete answer.
   The bridge sends both in `turn {speaking, text, full_text}` and speaks the
   short answer. The device offers the full answer through **Show more**.

That is push-to-talk, the same descoping as architecture §7.9: Hermes has no
duplex audio channel, so there is no barge-in. A tap during playback stops it.

---

## 5. Proactivity

Proactivity is two separate problems, and keeping them apart is the design:

- **Deciding what might be worth saying.** That takes judgement over messy
  context, so an LLM does it, in a Hermes profile.
- **Deciding whether to say it now.** That needs to be predictable,
  rate-limited and debuggable, so deterministic code does it, in the plugin.

The model proposes and the gate decides.

### 5.1 The charm profile (the custom agent)

A Hermes profile is an agent: its own model, skills, memory and cron jobs
(README, "Making the host reachable"). The proactive agent is **a profile named
`charm`, not a new harness**. That keeps every tool, MCP server and memory
Hermes already has, and the phone app sees it as one more agent to chat with
and debug.

It carries one skill, `charm-triage`, whose instructions say, in effect: look at
what has changed since your last run and at what is coming up, and return
**only** items a person would thank you for interrupting them about. Its output
is a contract, not prose:

```json
{
  "items": [
    {
      "dedupe_key": "cal:evt_8f2…:leave-by",
      "urgency": "now",
      "title": "Leave in 10 min",
      "body": "Dentist at 3:30, 18 min drive in current traffic.",
      "actions": ["done", "snooze"],
      "expires_at": "2026-12-11T15:30:00-05:00",
      "why": "event starts in 28 min; travel time from maps tool"
    }
  ]
}
```

`items: []` is the expected and most common answer. `why` is never shown on the
device. It is logged so a bad interruption can be traced to its reasoning.

It also has a tool of its own, `weather` (`charm/plugins/charm_weather`): now,
the next 24 hours and 7 days from Open-Meteo, in one call with no key. Without
it a model searches the web and reads a page, which took 3 to 37 seconds, or
makes the figures up. It is a separate plugin because Hermes loads plugins per
profile: this way only the charm profile has the tool. To install it, copy the
folder into the profile's `plugins/` directory, then:

```sh
hermes -p charm plugins enable charm_weather --no-allow-tool-override
```

and set `tools.tool_search.enabled: 'off'` in the profile's `config.yaml`.
Hermes otherwise keeps plugin tools behind a search step, which costs two more
model calls, and small models ask a question or guess instead of searching.

### 5.2 Where proposals come from

| Source | Mechanism | Exists today? |
|---|---|---|
| A halted turn: approval, clarify | `pre_approval_request`, `pre_tool_call(clarify)` hooks | **Yes**. Same hooks that push to the phone; add the charm as a sink |
| A finished background turn or artifact | `post_llm_call`, `post_tool_call` hooks | **Yes** |
| **Scheduled sweeps** | Cron jobs on the charm profile, `deliver=polyflow_agents_push`, prompt = run `charm-triage` over calendar / mail / watched sources | Cron and the delivery platform exist. The `charm` sink and the JSON contract are new |
| **Moments** | The bridge starts a triage turn on a device signal. The gate names the moment: `morning` is the first raise of the day between `moment_day_start` and noon (a morning brief), `return` is a raise after `moment_idle_s` away, outside quiet hours. The bridge gathers the same facts as a sweep, asks the charm profile for triage, and puts the cards to the gate. A calendar event coming up is left to the sweeps, which see the next hour every 30 minutes | **Yes** for `morning` and `return`. Set `moments: false` in the gate settings to turn them off |
| **Standing tasks** ("watch this price", "tell me when the PR merges") | Created by voice. The agent adds a `watch` to its reply and the bridge records it (`watches.json`, 12 at most, 7 days unless it says otherwise). Every sweep lists the watches, checks each, and proposes a card keyed `watch:<id>` when it has happened, which ends the watch. "Stop watching that" ends it by name. They are not cron jobs: the charm profile has no scheduler of its own, and one sweep checking a short list is cheaper than a job each | **Yes** |
| **The voice inbox** ("remind me at nine to call the dentist", "add milk to the shopping list", "note that the spare key is with Sam") | Created by voice. The agent adds `remind` (`what`, and `at` in the person's own time or `in_minutes`), `list` (`name`, `add`, `remove`, `clear`) or `note` to its reply, and `unremind` or `unnote` with a few words to drop one. The bridge records them (`reminders.json`, `lists.json`, `notes.json`: 40 reminders, 12 lists of 60 items, 200 notes) and tells the agent the time and what is kept with every turn, so they can be read back. A reminder becomes a `now` card at its time, to within half a minute, with Done and Later. The person chose that time, so it is outside the interrupt budget and quiet hours; do not disturb on the device still holds it | **Yes** |
| **Questions the agent asks unprompted** | A triage item with `kind: question`. Its buttons are the answers, in the agent's words (two at most, 11 characters). Tapping one starts a turn that gives the agent the question and the answer, so it can act and say what it did. It goes through the gate like any other proposal: it is not an approval and does not break quiet hours | **Yes** |

Cron runs currently produce prose for a channel, and the plugin's platform face
forwards whatever text arrives. The charm path parses the triage JSON and
**treats anything else as zero items**. A model that rambles must not become a
banner.

**Turning the sweeps on.** One cron job, on a profile whose scheduler is
running and which has the plugin enabled. It runs `charm/scripts/charm-sweep.sh`
first, which prints the facts for the sweep (kanban tasks that need you, GitHub
notifications, the next 12 hours of calendar, unread important mail, the
weather) and skips any source that is not signed in on the host. The model then
only judges that page. Copy the script into the profile's `scripts/` directory
and the `charm-triage` skill into its `skills/` directory, then:

```bash
hermes -p PROFILE cron create "*/30 7-21 * * *" "This is a scheduled charm sweep. Follow the charm-triage skill exactly. …" \
  --name charm-sweep --deliver polyflow_agents_push --skill charm-triage --script charm-sweep.sh
```

The scheduler looks for both in the profile that fires the job, not in the
root `~/.hermes`. A job that cannot find its script still runs, and the model
will go looking for it at length.

### 5.3 The attention gate (deterministic, in the plugin)

Every proposal, from any source, goes through one function before it reaches the
device:

1. **Dedupe** on `dedupe_key` over a rolling window. The same item proposed by
   three sweeps is one card.
2. **Expiry.** Drop anything whose `expires_at` has passed. Revoke a card when
   it expires while still shown.
3. **Tier by urgency.**
   - `now`: a haptic tap (a chime on the dev board, which has no motor) and
     wake the screen. Approvals and clarifies always land here, because a turn
     is halted on them.
   - `glance`: queued silently and shown on the next raise (§5.4). Most good
     proactive items belong here.
   - `digest`: held for the morning or evening brief.
4. **Budget.** At most *N* `now` interruptions per hour that are not approvals
   (start at 2). An item over budget is demoted to `glance`, not dropped.
5. **Quiet hours and DND** (from the device's `state.dnd` and a host config
   window) demote `now` to `glance`, except approvals the user opted in for.
6. **Feedback.** `snooze` and swipe-away without action are recorded against the
   `source` and a coarse topic. They are written back to the charm profile's
   memory ("user dismissed 4/5 package-tracking cards this week") so the next
   triage sees them. The model learns your threshold and the gate enforces it
   in the meantime.

The gate's state (queues, budget counters, dedupe set) lives on disk next to
`devices.py`'s registry. The plugin's faces run in different processes, and
cron delivery arrives in the messaging gateway, not in `hermes serve`.

### 5.4 Glances replace always-listening

A Muse-like device knows *when you are looking*. Ours gets that from the IMU,
not the microphone. A raise or a pick-up (a wrist-tilt or lift gesture on the
QMI8658, which can wake the S3 from light sleep) lights the screen. The device
sends `state {raised: true}`, and the bridge flushes the `glance` queue in
priority order. `card.seen` tells the gate what actually reached your eyes, so
an item is not counted as delivered while the device sat face down in a bag.

This is the cheapest signal that makes proactivity feel timely, and it costs no
privacy.

---

## 6. Screens (466 × 466, round)

Mostly black for the AMOLED. Everything sits inside the inscribed circle, and
the corners do not exist.

- **Face:** the time, plus a ring segment per queued glance card. The ring's
  colour is the agent accent (architecture §12 q1), so it matches the app.
- **Listening / thinking / speaking:** an avatar state and a single caption
  line. This is where the Muse's "Tamagotchi" character would go, and it is a
  design decision.
- **Card:** title, two lines of body, at most two action buttons at the bottom
  arc. Swipe left to dismiss, tap `more` to start a voice turn in that card's
  session.
- **Camera:** a live viewfinder while the side button is double-pressed;
  release to send the still with whatever you say next.
- **Approval:** the command, truncated, with **Deny** and **Approve once** as
  buttons. "Always" stays phone-only on purpose: too consequential for a tap on
  a 1.75" screen.

---

## 7. Listening: what v1 does, and what it deliberately does not

- **v1: push-to-talk only.** No audio leaves the device unless a finger is on
  it.
- **v2, optional: on-device wake word.** ESP-SR WakeNet runs locally on the S3,
  using the dual mics through the AFE. Nothing is sent until the wake word
  fires, after which it behaves exactly like PTT. It needs a custom wake-word
  model or one of Espressif's stock words, and it costs continuous mic and DSP
  power, so measure the battery hit first.
- **Not planned: ambient transcription** (record everything, mine it for
  proactive suggestions). It would be a different product: continuous Wi-Fi
  audio streaming that a small LiPo cannot sustain, consent issues for everyone
  near you, and a transcript store that would need its own retention policy.
  Meta reportedly keeps its proactive context in a buffer purged every 24 h. If
  we ever go there, that is the floor, not the ceiling.

---

## 8. Risks & open questions

| Risk | Severity | Mitigation |
|---|---|---|
| `auth_middleware` may not cover or accept WebSocket upgrades on plugin routes | High: blocks §3 as drawn | Spike first (C0). Fallbacks: `/api/auth/ws-ticket`; or long-poll `GET /charm/inbox` plus POSTs for audio |
| MicroLink is beta, and its cellular path is slow at the default 115200 baud (~6.5 KB/s PPP measured on a SIM7600) | Medium | Opus-compressed push-to-talk audio is ~3 KB/s and a JPEG still is tens of KB, so it fits. Raise the UART baud. Fallback: the device opens an outbound TLS connection to a small relay that sits on the tailnet, so no Tailscale is needed on the device |
| Only SIMCom Cat-1 modems are supported by MicroLink | Low | It is the right class for now. Moving to a smaller LTE-M part (nRF91M1) means taking the relay fallback above |
| The LTE antenna in a small case (§2.4) | High: it decides range and battery life | Plastic enclosure, flex antenna, tune with a NanoVNA. Prototype the enclosure before rev B |
| The ESP32-S3-PICO-1 runs out of pins (display + camera + audio + modem) | Medium | Pin map before layout. PDM mics save pins. If it still does not fit, an ESP32-P4 + ESP32-C6 pair has a MIPI camera port and many more pins, at a power cost |
| Triage over-interrupts | Medium: it kills the product | The gate's budget and tiers (§5.3) hold regardless of what the model says. `why` logging. Start conservative |
| Cron sweeps cost tokens around the clock | Medium | Sweep every 30–60 min, use a cheap model on the charm profile (cron jobs take `model`), and use `no_agent`/`script` jobs to pre-filter (did anything change?) before waking an LLM |
| Battery: AMOLED plus Wi-Fi plus a speaker on a small LiPo | Medium | Mostly black UI. Wi-Fi modem sleep with a DTIM-aligned keepalive. Light sleep with an IMU wake. Measure in C1 |
| Audio codec parts unconfirmed | Low | Read the schematic before writing drivers |
| Speaker too quiet or too tinny for TTS | Low | Caption every reply. TTS is a bonus, not the only channel |
| Cron delivery runs in the messaging gateway's process, not `hermes serve` | Low: already true of push | The gate's state is on disk (§5.3), the same pattern `devices.py` uses |

---

## 9. Milestones

| M | Deliverable | Proves |
|---|---|---|
| **C0** | Spike: a WS route in the plugin, reached from a laptop script with the app's credential | §3.2, the only real unknown on the host side |
| **C1** | Firmware skeleton: display, touch, Wi-Fi provisioning, connect, `hello`, battery and charging on screen | The toolchain and board bring-up. A power baseline |
| **C2** | Push-to-talk turn end to end (§4.1), caption plus TTS | The bridge's audio path, and the charm profile receiving turns |
| **C3** | Approvals and clarifies as cards, `card.revoke` when answered on the phone | The best single reason to own the device |
| **C4** | Charm profile, `charm-triage` skill, cron sweeps, attention gate, glance queue on raise | Proactivity (§5) |
| **C5** | Moments (morning brief, pre-event), standing tasks by voice, feedback into memory | It feels like it picks the moment |
| C6 | Wake word (§7 v2) | Optional, after a battery measurement |

A hardware track runs alongside, independent of C1–C4 until the two meet:

| H | Deliverable | Proves |
|---|---|---|
| **H0** | On the LILYGO T-SIM7670G-S3: MicroLink over Wi-Fi, then over cellular, with a handover between the two. A camera still sent to the host | Off-home reachability, real throughput, LTE power draw |
| **H1** | A pin map and power budget for the PICO-1 board. Schematic in KiCad | That one S3 can drive everything |
| **H2** | Rev A board, assembled. Firmware from C1–C4 runs on it with a board config change | The custom device works |
| **H3** | Antenna tuning, a 3D-printed enclosure, battery-life measurements | It can live in a pocket |
| H4 | Rev B: smaller, final enclosure | It is a charm |

**Where this stands:** C0, and the host side of C2–C4, are built and tested
against the simulator: the WebSocket route, push-to-talk and typed turns with
TTS, approval and clarify cards with revoke, the gate, the `charm-triage` skill
and cron triage. The device side of C2–C4 runs in `charm-sim`, the same portable
core the board will use. What remains is C1 (the ESP-IDF HAL on real hardware),
C5 and the H track.

C0 comes first because it is cheap and it decides between a socket and
long-poll. That choice shapes both ends. H0 can start as soon as the LILYGO
board arrives.
