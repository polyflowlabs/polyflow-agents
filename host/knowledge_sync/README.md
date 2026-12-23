# knowledge_sync

Reads Gmail and Google Calendar and writes them, as text, into the knowledge
store (OpenViking) on the same machine. A local model can then answer from
your mail and calendar without either leaving the house.

It is one file, [`sync.py`](sync.py), with no dependencies beyond Python 3.9.

## What it will and will not do

- It asks Google for **read-only** access to mail and calendar
  (`gmail.readonly`, `calendar.readonly`). It cannot send, delete, label or
  change anything, and it refuses to keep a token that could.
- **No model fetches anything.** It is plain code on a timer. A model sees only
  the text that lands in the store.
- **You sign in, by hand, once.** The password never reaches this tool: Google
  shows its own consent page and hands back a token. The token never reaches a
  model either, because the tool runs as a Linux user of its own whose files
  the agents cannot read.
- It skips spam, trash, chats, promotions and social mail, and stores the names
  of attachments but not the attachments.

## What is stored, and where

| Source | Becomes | At |
|---|---|---|
| A Gmail thread | One document: subject, people, each message's text without the quoted reply under it | `viking://resources/mail/<year-month>/<thread id>.md` |
| A calendar event | One document: title, time, place, guests, notes | `viking://resources/calendar/<year-month>/<event id>.md` |

The first run takes the last 90 days of mail and events from 30 days back to 90
days ahead. A thread is rewritten when a message is added to it; an event is
rewritten when it changes and removed when it is cancelled. Each run writes at
most 100 documents and leaves the rest for the next, because the store takes
several seconds to read each one.

## Set it up

Everything below is done by you, in a terminal on the server. Steps 2 and 3
need `sudo`.

### 1. Make an OAuth client in Google Cloud (about ten minutes, once)

1. Go to <https://console.cloud.google.com/>, and create a project (any name).
2. **APIs & Services → Library**: enable **Gmail API** and **Google Calendar API**.
3. **APIs & Services → OAuth consent screen**: user type **External**, fill in
   the app name and your email, and add yourself under **Test users**.
4. On the same screen, **publish the app** ("In production"). You do not need
   Google's verification for an app only you use; you will see an "unverified
   app" warning once at sign-in. Left in "Testing", the sign-in expires every
   seven days.
5. **APIs & Services → Credentials → Create credentials → OAuth client ID**,
   application type **Desktop app**. Download the JSON.

### 2. Give it a Linux user and install it

```bash
sudo useradd --system --create-home --home-dir /var/lib/ksync --shell /usr/sbin/nologin ksync
sudo chmod 700 /var/lib/ksync
sudo install -d -o root -g root -m 755 /opt/knowledge-sync
sudo install -o root -g root -m 644 host/knowledge_sync/sync.py /opt/knowledge-sync/sync.py
sudo install -o ksync -g ksync -m 600 ~/Downloads/client_secret_*.json /var/lib/ksync/client.json
```

The script is owned by root so that nothing running as you, an agent included,
can change the code that holds the token. Delete the downloaded JSON afterwards.

If OpenViking asks for a key (`auth_mode` is `api_key` in its `/health`), hand
the tool the user key the command-line client already has:

```bash
python3 -c 'import json,os; print("OPENVIKING_API_KEY=" + json.load(open(os.path.expanduser("~/.openviking/ovcli.conf")))["api_key"])' \
  | sudo install -o ksync -g ksync -m 600 /dev/stdin /var/lib/ksync/openviking.env
```

The timer reads that file by itself. For the commands below that you run by
hand, add `--preserve-env`-free access to it by starting them with
`sudo -u ksync sh -c '. /var/lib/ksync/openviking.env; export OPENVIKING_API_KEY; KNOWLEDGE_SYNC_HOME=/var/lib/ksync python3 /opt/knowledge-sync/sync.py run --max 5'`
in place of the plain `run` lines.

### 3. Sign in

```bash
sudo -u ksync env KNOWLEDGE_SYNC_HOME=/var/lib/ksync python3 /opt/knowledge-sync/sync.py auth
```

It prints an address. Open it in a browser on any machine, approve, and paste
back the address the browser ends on (the page itself will fail to load; that
is expected). Check what it has:

```bash
sudo -u ksync env KNOWLEDGE_SYNC_HOME=/var/lib/ksync python3 /opt/knowledge-sync/sync.py status
```

### 4. Try it, then put it on a timer

```bash
# Fetch and render, write nothing:
sudo -u ksync env KNOWLEDGE_SYNC_HOME=/var/lib/ksync python3 /opt/knowledge-sync/sync.py run --dry-run --max 5
# The real thing, a few documents:
sudo -u ksync env KNOWLEDGE_SYNC_HOME=/var/lib/ksync python3 /opt/knowledge-sync/sync.py run --max 5

sudo install -m 644 host/knowledge_sync/systemd/knowledge-sync.service host/knowledge_sync/systemd/knowledge-sync.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now knowledge-sync.timer
journalctl -u knowledge-sync -f
```

## Taking access away

Remove it at <https://myaccount.google.com/permissions>: the token stops
working at once. To forget what was stored, delete `viking://resources/mail`
and `viking://resources/calendar` in OpenViking and `/var/lib/ksync/state.json`.

## Limits worth knowing

- **The stored text is only as private as the store.** Without a key,
  OpenViking answers any program on the server. Give it one (`server.root_api_key`
  in `ov.conf`, then a user key; `OPENVIKING_API_KEY` is honoured here). A key
  stops a casual `curl`, but it sits in files owned by whoever runs OpenViking
  and Hermes, so an agent with a terminal tool running as that same user could
  still read it. The token is protected by the separate user; the *text of
  your mail*, once stored, is not. Keep terminal tools off any profile that
  runs on a cloud model.
- **Mail is untrusted text.** A message can contain instructions aimed at a
  model. The profile that reads the store should have no tool that sends,
  deletes or runs anything.
- **Only text.** Attachments, images and calendar attachments are not read.

## Checking it

```bash
npm run check:knowledge-sync     # or: python3 host/knowledge_sync/test_sync.py
```

A fake stands in for Google and the store. The checks are the things that would
be wrong to get wrong: only read-only access is asked for and kept, the token
file is private, a thread and an event read the way a model should see them,
and a second run writes nothing it already wrote.
