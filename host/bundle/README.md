# The host, as a bundle

The private half of the host, started by one command: a local model, an
embedding model, the knowledge store, the mail and calendar sync, and Hermes
with two agents: a private one that answers from them, and a cloud one for
everything else. Linux first; it also runs under Docker Desktop on a Mac, on the processor alone.

```bash
curl -fsSL https://raw.githubusercontent.com/polyflowlabs/polyflow-agents/main/host/install.sh | sh
```

That needs Docker and nothing else. It puts five small files in
`~/polyflow-host` ([`../install.sh`](../install.sh) is short; read it first if
you like) and runs `~/polyflow-host/polyflow-host up`. `polyflow-host update`
does the same again later; settings (`.env`) and everything stored are kept.
From a copy of this repository, `./polyflow-host up` in this folder is the
same thing.

The first start downloads the models (1 to 10 GB, by the size chosen) and
the bundle's five images, of which the agent (Hermes) and its desktop sandbox
are several gigabytes each. After that it starts in under a minute, and comes
back by itself after a restart of the machine.

The images are published from this repository
([`host-images.yml`](../../.github/workflows/host-images.yml)) for Intel/AMD
and Arm processors. `POLYFLOW_VERSION` picks a published version other than
the latest. `./polyflow-host up --build` builds them from this folder instead,
which is also what happens when they cannot be downloaded.

It ends by showing a QR code. Scan it with the phone's camera and the app
connects: nothing to type. `./polyflow-host pair-phone` shows a new code for
another phone, or later; a code works once, for ten minutes.

It also shows a username and a password, **once**, for connecting by hand: add
a server in the phone app with this machine's address, port 9119, and those
two.

## What it starts

| Service | What it is | Reaches the internet? |
|---|---|---|
| `models` | Runs once: chooses a model for this machine, downloads it, checks it | Yes, to download |
| `model` | The chat model (llama.cpp) | No |
| `embed` | The embedding model, on the processor | No |
| `store` | OpenViking, the knowledge store | No |
| `sync` | Reads a mailbox and calendars, read-only, every 15 minutes, and without a pause while a first pass still has mail waiting ([`../knowledge_sync`](../knowledge_sync)) | Yes, to your mail and calendar servers |
| `agent` | Hermes, with both agents and the phone and watch plugin | Yes: the cloud agent's model, and push notifications |
| `sandbox` | Where the cloud agent's shell, files, code and desktop run | Yes; it cannot reach the models or the store |
| `door` | Forwards port 9119 to the agent and port 9121 to its watch door; and, for this machine only, `127.0.0.1:1933` (store) and `127.0.0.1:8883` (model) | Holds nothing |

## The privacy rule is the wiring

- The models and the store are on a network with **no route out of the
  machine**. Text that reaches them cannot be sent anywhere by them.
- The private agent has **no shell, no file tools and no browser**: it reads
  and writes its memory, and asks.
- The cloud agent's shell, files, code and desktop **run in the sandbox**, a
  separate container that is not on the private network and holds no key. It
  has no memory provider and no key to the store. See "Two agents" for what
  this does and does not promise.
- The mail password is in a volume that **only the sync container mounts**. No
  agent, and no other container, can read it.
- The store **asks for a key from its first minute**. The key is made on the
  first start and handed only to the sync and the private agent.
- The agent **asks for a login**. The password is made on the first start and
  shown once; only its hash is kept, in a volume the agent can read and cannot
  write.

None of this needs a Linux user, a systemd unit or a file edited by hand.

## Choosing the model

`up` chooses by itself, and `--model` overrides it:

| Preset | Model | Window | Needs | Chosen when |
|---|---|---|---|---|
| `large` | Qwen3 14B | 32K | 14 GB on the card | a card with 15 GB or more |
| `medium` | Qwen3 8B | 32K | 9 GB on the card | a card with 10 GB or more |
| `small` | Qwen3 4B | 16K | 5 GB | a smaller card, or no card and 12 GB of memory |
| `tiny` | Qwen3 0.6B | 8K | 1.5 GB | anything less; fit for checking the wiring, not for answers |

A card is used when the machine has `/dev/dri`, through Vulkan, which covers
AMD, Intel and NVIDIA. Only AMD cards report their memory in a place a
container can read; with another card, name the preset:
`./polyflow-host up --model medium`. `POLYFLOW_GPU=off` keeps to the processor.

## Mail and calendar

```bash
./polyflow-host connect-mail --address you@example.com
./polyflow-host connect-calendar --ics 'https://calendar.google.com/calendar/ical/…/basic.ics'
./polyflow-host connect-calendar --caldav https://caldav.icloud.com --user you@icloud.com
```

Mail is read over IMAP with an **app password**: one your provider makes for
this app alone, that you can take back at any time. `connect-mail` asks for it
without showing it, inside the one container that keeps it. There is no
browser sign-in and nothing to set up with anyone first. Which providers work,
and where each makes an app password:
[`../knowledge_sync/README.md`](../knowledge_sync/README.md).

It only ever reads: the mailbox is opened read-only and nothing is marked as
read. That is a rule kept by this code, since an app password itself could do
more.

`./polyflow-host status` then shows the store filling in. The first pass is
slow, because the local model reads every conversation: allow hours for a few
thousand.

## Two agents, one Hermes

Hermes runs in the bundle as published, with two plugins added when the image
is built: OpenViking's memory provider, and this repository's
[`polyflow_agents_push`](../polyflow_agents_push) for the phone and the watch.
The app shows one server with two agents.

| | `default`, the private agent | `cloud` |
|---|---|---|
| Model | The local one | The provider you connect |
| Memory | The store: your mail and calendar | Its own notes; no key to the store |
| Tools | Memory, questions, building apps, and handing a task to the cloud agent | Shell, files, code, computer use, web, skills, and building apps |
| Where its tools run | Nowhere: it has none that run | The sandbox |

```bash
./polyflow-host connect-cloud --model <name>            # OpenRouter
./polyflow-host connect-cloud --model <name> --url https://…/v1   # any OpenAI-compatible address
```

It asks for the key without showing it, and the key goes straight into a
volume that one no-network step can write and Hermes can only read. The cloud
agent appears after that; until then there is only the private one.
`disconnect-cloud` forgets the key and keeps the conversations.

**One agent to talk to.** Once the cloud agent is connected, the private
agent can hand it a task that is hard and not private, such as building an
app. It writes the task; your phone shows you that exact text and asks; if you
allow it, the cloud agent does the work in its own conversation and sandbox
and the private agent tells you what came back. Nothing is sent before you
allow it, and only the text you read is sent: not the conversation, not the
agent's memory, no files. Each project can be set to ask every time (the
default), to allow without asking, or never to hand off. General always asks.
An app the cloud agent builds this way opens under the cloud agent, never the
private one.

Be clear about what this is. The private agent is the one that reads your
mail, and it writes the text. It is told never to put anything from mail,
calendar, contacts or notes in a task, but it is a small model and nothing
checks its work except you, reading the card. In a project set to allow
without asking, nothing does. The tool exists only for the private agent and
only while a cloud agent is connected; the cloud agent is given nothing new
and cannot call it.

**What keeps the cloud agent from your mail.** Both agents are one Hermes
process in one container, which holds the store's key. So the rule is about
what the cloud agent can do there, not about a wall between two machines:

- What it runs, it runs in the sandbox: a different container, with no key in
  it and no route to the store or the models. That includes the desktop it
  sees and clicks in computer use, and the browser on that desktop.
- Its web tool refuses private addresses and local files.
- The tools that Hermes would run in its own container are **not given to
  it**. The one that matters is the `browser` toolset: its Chromium runs in
  the sandbox, but the Python the model writes for it runs in Hermes's
  container, where it could read the store's key. The cloud agent browses
  through computer use instead. Image reading, delegation and scheduled jobs
  are left out until they are checked. Building apps and saving files
  (the `apps` toolset, from the Polyflow plugin) is given to both agents: those
  tools take their content in the call and write it into the plugin's own
  store, and read nothing. Add one to `CLOUD_TOOLSETS` in
  [`agent/start.py`](agent/start.py) only after showing it cannot read a file
  there.
- Hermes downloads nothing into itself after the image is built.

Both agents' configuration is written again at every start.

- **Reaching it.** Port 9119 is open to the network this machine is on, so the
  phone can find it; the login is all that guards it, and the connection is
  plain HTTP. On a network you do not trust, bind it to an address that is
  private already, such as a Tailscale one: `POLYFLOW_AGENT_BIND=100.x.y.z`.
  `POLYFLOW_AGENT_PORT` moves the port.
- **Phones.** A phone that scanned a code signs in with a token of its own,
  not the password. The code in the QR is traded for it once, at the side door
  (port 9121, `POST /pair`); the plugin keeps only hashes
  ([`pairing.py`](../polyflow_agents_push/pairing.py)) and tells Hermes's
  sign-in gate which tokens are good. `./polyflow-host phones` lists them and
  `unpair-phone <id>` signs one out, leaving the others and the password
  alone. The link in the code names the address the phone should use: the one
  the agent is bound to, else this machine's address on its network;
  `POLYFLOW_ADDRESS` in `.env` names another. If the camera will not open the
  link, copy it into the app's address field.
- **A watch.** `./polyflow-host pair-watch my-watch` shows the address, name
  and token to set on it. Watches come in on port 9121 (`POLYFLOW_WATCH_PORT`),
  not 9119: Hermes opens a plugin's socket only to someone signed in, and a
  watch holds nothing but the token it was paired with. Behind that port,
  [`agent/watch_door.py`](agent/watch_door.py) takes one request, the one that
  opens the watch bridge's socket, and passes it on with the bridge's own
  sign-in; the bridge then checks the watch's token. A watch talks to the
  private agent.
- **The password.** `./polyflow-host new-password` replaces it and signs
  every device out.
- **Another Hermes.** `POLYFLOW_HERMES_IMAGE` names the image to build on,
  with `up --build`. A
  Hermes that already runs on this machine can use the bundle's model and
  store instead: `./polyflow-host hermes-profile` writes it a profile called
  "private" with the same limits.

## Day to day

```bash
./polyflow-host status      # what is running, which model, what has synced
./polyflow-host new-password
./polyflow-host sync-now    # do not wait for the timer
./polyflow-host logs sync   # watch one service
./polyflow-host down        # stop; everything stored is kept
```

To forget everything: `docker compose -f compose.yml down --volumes`.

## Licences

The bundle starts other people's software as services of their own, unmodified:
Hermes (MIT), llama.cpp (MIT), the Qwen3 models (Apache-2.0), nginx
(BSD-2-Clause), and
**OpenViking, which is AGPL-3.0**. Running it unmodified beside our code is
within that licence, but anyone who ships this bundle to others should read it:
changes to OpenViking itself would have to be published.

## Checking it

```bash
npm run check:bundle        # or: python3 host/bundle/test_bundle.py
```

Checks the model chooser's rules and the compose files' privacy wiring without
starting anything. Starting it for real is `./polyflow-host up --model tiny`,
which needs about 9 GB of disk and no graphics card.

## What the images pass on

The published images contain other projects' work under their own licences:
Hermes and its sandbox (MIT, Nous Research), OpenViking (AGPL-3.0, installed
unchanged from PyPI in `store`), Piper (GPL-3.0, as Hermes ships it) with the
LJ Speech voice (public domain), and the Debian and Python base images. Piper's
default voice, lessac, is licensed for research only and is deliberately not
used.
