# The host, as a bundle

The private half of the host, started by one command: a local model, an
embedding model, the knowledge store, and the mail and calendar sync. Linux
first; it also runs under Docker Desktop on a Mac, on the processor alone.

```bash
./polyflow-host up
```

The first start downloads the models (1 to 10 GB, by the size chosen) and
builds three small images. After that it starts in under a minute, and comes
back by itself after a restart of the machine.

## What it starts

| Service | What it is | Reaches the internet? |
|---|---|---|
| `models` | Runs once: chooses a model for this machine, downloads it, checks it | Yes, to download |
| `model` | The chat model (llama.cpp) | No |
| `embed` | The embedding model, on the processor | No |
| `store` | OpenViking, the knowledge store | No |
| `sync` | Reads Gmail and Google Calendar, read-only, every 15 minutes ([`../knowledge_sync`](../knowledge_sync)) | Yes, to Google |
| `door` | Forwards `127.0.0.1:1933` (store) and `127.0.0.1:8883` (model) for the agent host | Holds nothing |

## The privacy rule is the wiring

- The models and the store are on a network with **no route out of the
  machine**. Text that reaches them cannot be sent anywhere by them.
- The Google token is in a volume that **only the sync container mounts**. No
  agent, and no other container, can read it.
- The store **asks for a key from its first minute**. The key is made on the
  first start and handed only to the sync and, through `hermes-profile`, to
  the one Hermes profile that is meant to read the store.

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

## Letting Hermes use it

```bash
./polyflow-host hermes-profile          # the profile is called "private"
```

This writes a Hermes profile that runs on the bundle's model alone, with the
store as its memory and no terminal or file tools. Restart `hermes serve` and
it appears as an agent in the app.

Hermes itself is not in the bundle yet; it runs on the machine as before.

## Day to day

```bash
./polyflow-host status      # what is running, which model, what has synced
./polyflow-host sync-now    # do not wait for the timer
./polyflow-host logs sync   # watch one service
./polyflow-host down        # stop; everything stored is kept
```

To forget everything: `docker compose -f compose.yml down --volumes`.

## Licences

The bundle starts other people's software as services of their own, unmodified:
llama.cpp (MIT), the Qwen3 models (Apache-2.0), nginx (BSD-2-Clause), and
**OpenViking, which is AGPL-3.0**. Running it unmodified beside our code is
within that licence, but anyone who ships this bundle to others should read it:
changes to OpenViking itself would have to be published.

## Checking it

```bash
npm run check:bundle        # or: python3 host/bundle/test_bundle.py
```

Checks the model chooser's rules and the compose files' privacy wiring without
starting anything. Starting it for real is `./polyflow-host up --model tiny`,
which needs about 3 GB of disk and no graphics card.
