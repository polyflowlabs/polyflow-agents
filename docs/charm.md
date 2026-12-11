# Charm — a wearable front end for the same agents

**Status:** design. Nothing here is built yet. It describes a second front end
for the Hermes stack the app already uses, on the Waveshare
ESP32-S3-Touch-AMOLED-1.75 (the cased `-B` variant), and the host-side work
that makes it proactive rather than only something you talk to.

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
- Working away from home Wi-Fi without a phone hotspot (§8).
- Chat history, settings or agent management. The phone app keeps those.

---

## 2. The hardware

From Waveshare's wiki and product page. **Verify the audio parts against the
schematic before writing drivers.** The listings agree on "dual mics and
speaker" but not on which codec chips.

| Part | What it is | What we use it for |
|---|---|---|
| ESP32-S3R8 | 2× Xtensa LX7 @ 240 MHz, Wi-Fi 4 + BLE 5, vector instructions | Everything; ESP-SR wake word runs on it |
| 8 MB PSRAM / 16 MB flash | | LVGL frame buffers, audio ring buffers, TTS clip |
| 1.75" AMOLED, 466 × 466, CO5300 over QSPI | Round, true black | Cards, avatar, waveform. Black pixels are off, so a mostly black UI saves power |
| CST9217 touch (I²C, 2-point) | | Tap, long-press-to-talk, swipe to dismiss |
| Dual microphone array (likely an ES7210 ADC) | Two mics, so beamforming and noise suppression are possible | Push-to-talk capture; ESP-SR AFE |
| Speaker output (likely an ES8311 codec) | Small speaker | TTS replies, chimes |
| QMI8658 6-axis IMU | | **"Raised / picked up"** = the glance signal (§5.4) |
| PCF85063 RTC | | Wall clock while asleep; quiet hours |
| AXP2101 PMIC | Battery charge and fuel gauge | Battery %, charging state. The "No BAT" listing means you supply the LiPo |
| microSD | | Optional: offline queue, logs |

There is **no vibration motor**, so a chime and a wake-on-screen are the only
ways to interrupt. That raises the bar for interrupting (§5.3).

### Firmware stack

**ESP-IDF + LVGL 9 + ESP-SR**, in C. Not Arduino and not ESPHome:

- Waveshare's own LVGL examples for this board are ESP-IDF, and the CO5300 and
  CST9217 drivers are in the Espressif component registry.
- ESP-SR (WakeNet, plus the AFE for AEC and noise suppression) is an ESP-IDF
  component and is the reason to use an S3 at all.
- `esp_websocket_client`, `esp_http_client` and `esp_audio_codec` (MP3/AAC
  decode for the TTS reply) are first-party components.

It lives in this repo under `charm/` with its own CI job (`idf.py build` in the
`espressif/idf` container), for the same reason the host plugin does: the
device and the plugin share a contract, and drift between them stays invisible
until something silently stops arriving.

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
flash encryption on). Token mode is simplest for a device with no keyboard.
**Open question:** does `auth_middleware` guard WebSocket upgrades on plugin
routes, and does it accept a bearer header on the upgrade? If not, fall back to
`/api/auth/ws-ticket` (what the app uses for `/api/ws`), or to HTTP long-poll
for the down channel (§8).

---

## 4. The device protocol

JSON text frames for control, binary frames for audio. Versioned from the
first frame. The device never sees a Hermes type.

**Device → bridge**

| Frame | When |
|---|---|
| `hello {v, device_id, fw, battery, charging}` | On connect. The bridge registers it in `devices.py` as `kind: "charm"` |
| `state {raised, charging, battery, dnd}` | On change. `raised` comes from the IMU (§5.4) |
| `ptt.start {sample_rate: 16000, channels: 1}` then binary PCM, then `ptt.end` | Held talk |
| `ptt.cancel` | Released too early, or swiped away |
| `card.action {card_id, action}` | Tap on a card button (`approve`, `deny`, `more`, `done`, `snooze`) |
| `card.seen {card_ids}` | Cards actually shown on a raised, lit screen. This feeds the gate |

**Bridge → device**

| Frame | Meaning |
|---|---|
| `turn {state: listening\|thinking\|speaking\|done\|error, text?}` | Drives the avatar and the caption |
| `say {mime, bytes}` (binary, chunked) | TTS of the reply. MP3, which `esp_audio_codec` decodes |
| `card {id, urgency, title, body, actions[], expires_at, source}` | A proactive item or an approval (§5) |
| `card.revoke {id}` | Resolved elsewhere (for example on the phone) or expired. Mirrors the data-only `resolved` push the app already gets |

### 4.1 A voice turn, end to end

1. Long-press. The device sends `ptt.start` and streams 16 kHz mono PCM while
   the finger is down. It shows a waveform.
2. On `ptt.end` the bridge wraps the PCM as WAV and calls
   `/api/audio/transcribe` in-process, then shows the transcript
   (`turn {thinking, text}`).
3. It submits that text as a turn on the charm's own session, on the **charm
   profile** (§5.1), through the same in-process gateway the app's turns use.
   An approval raised mid-turn becomes a `card` with `urgency: now`.
4. On the settled reply it sends `turn {speaking, text}` and the result of
   `/api/audio/speak` as `say`.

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

### 5.2 Where proposals come from

| Source | Mechanism | Exists today? |
|---|---|---|
| A halted turn: approval, clarify | `pre_approval_request`, `pre_tool_call(clarify)` hooks | **Yes**. Same hooks that push to the phone; add the charm as a sink |
| A finished background turn or artifact | `post_llm_call`, `post_tool_call` hooks | **Yes** |
| **Scheduled sweeps** | Cron jobs on the charm profile, `deliver=polyflow_agents_push`, prompt = run `charm-triage` over calendar / mail / watched sources | Cron and the delivery platform exist. The `charm` sink and the JSON contract are new |
| **Moments** | The bridge starts a triage turn on a device signal: the first raise of the day (a morning brief), a raise after a long idle, 30 min before a calendar event | New. This is what makes it feel like "it picks the moment" |
| **Standing tasks** ("watch this price", "tell me when the PR merges") | Created by voice. The charm profile turns them into cron jobs through `/api/cron/jobs` and says when they will be checked | Cron API exists. The skill instructions are new |

Cron runs currently produce prose for a channel, and the plugin's platform face
forwards whatever text arrives. The charm path parses the triage JSON and
**treats anything else as zero items**. A model that rambles must not become a
banner.

### 5.3 The attention gate (deterministic, in the plugin)

Every proposal, from any source, goes through one function before it reaches the
device:

1. **Dedupe** on `dedupe_key` over a rolling window. The same item proposed by
   three sweeps is one card.
2. **Expiry.** Drop anything whose `expires_at` has passed. Revoke a card when
   it expires while still shown.
3. **Tier by urgency.**
   - `now`: chime and wake the screen. Approvals and clarifies always land
     here, because a turn is halted on them.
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
| Off-home connectivity: the ESP32 cannot run a Tailscale client | Medium | v1 is home Wi-Fi plus phone hotspot, with the phone or a subnet router on the tailnet. Do not expose `hermes serve` publicly to fix this |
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

C0 comes first because it is cheap and it decides between a socket and
long-poll. That choice shapes both ends.
