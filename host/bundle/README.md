# The host, as a bundle

The private half of the host, started by one command: a local model, an
embedding model, the knowledge store, the mail and calendar sync, and a Hermes
agent that answers from them. Linux first; it also runs under Docker Desktop on a Mac, on the processor alone.

```bash
./polyflow-host up
```

The first start downloads the models (1 to 10 GB, by the size chosen) and
Hermes (1.4 GB), and builds four images. After that it starts in under a
minute, and comes back by itself after a restart of the machine.

It ends by showing a username and a password, **once**. Add a server in the
phone app with this machine's address, port 9119, and those two.

## What it starts

| Service | What it is | Reaches the internet? |
|---|---|---|
| `models` | Runs once: chooses a model for this machine, downloads it, checks it | Yes, to download |
| `model` | The chat model (llama.cpp) | No |
| `embed` | The embedding model, on the processor | No |
| `store` | OpenViking, the knowledge store | No |
| `sync` | Reads Gmail and Google Calendar, read-only, every 15 minutes ([`../knowledge_sync`](../knowledge_sync)) | Yes, to Google |
| `agent` | Hermes, with the model above, the store as its memory, and the phone and watch plugin | No |
| `door` | Forwards port 9119 to the agent; and, for this machine only, `127.0.0.1:1933` (store) and `127.0.0.1:8883` (model) | Holds nothing |

## The privacy rule is the wiring

- The models, the store and the agent are on a network with **no route out of
  the machine**. Text that reaches them cannot be sent anywhere by them.
- The agent has **no shell, no file tools and no browser**: it reads and writes
  its memory, and asks. Its configuration is written again at every start.
- The Google token is in a volume that **only the sync container mounts**. No
  agent, and no other container, can read it.
- The store **asks for a key from its first minute**. The key is made on the
  first start and handed only to the sync and the agent.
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
./polyflow-host connect-google ~/Downloads/client_secret_….json
```

It asks Google to let it **read** mail and calendar and nothing else, and you
approve that in your own browser; your password never comes near this machine.
Making the client JSON is ten minutes in Google Cloud, once:
[`../knowledge_sync/README.md`](../knowledge_sync/README.md), step 1. (That
step is the one still to be removed for people who are not developers.)

`./polyflow-host status` then shows the store filling in. The first pass is
slow, because the local model reads every thread: allow hours for a few
thousand.

## The agent

Hermes runs in the bundle as published, with two plugins added when the image
is built: OpenViking's memory provider, and this repository's
[`polyflow_agents_push`](../polyflow_agents_push) for the phone and the watch.

- **Reaching it.** Port 9119 is open to the network this machine is on, so the
  phone can find it; the login is all that guards it, and the connection is
  plain HTTP. On a network you do not trust, bind it to an address that is
  private already, such as a Tailscale one: `POLYFLOW_AGENT_BIND=100.x.y.z`.
  `POLYFLOW_AGENT_PORT` moves the port.
- **The password.** `./polyflow-host new-password` replaces it and signs
  every device out.
- **What it cannot do yet.** With no route out it cannot send push
  notifications, so the phone hears from it only while the app is open. It is
  one agent on the local model; an agent on a cloud model, for work that is
  not private, is not in the bundle yet.
- **Another Hermes.** `POLYFLOW_HERMES_IMAGE` names the image to build on. A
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
