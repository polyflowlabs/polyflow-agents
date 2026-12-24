# knowledge_sync

Reads a mailbox and calendars and writes them, as plain text, into the
knowledge store (OpenViking), where the private agent can find them. It runs
on a timer, as code: no model fetches anything.

It speaks the protocols every provider speaks, IMAP for mail and CalDAV or a
private iCalendar address for calendars, and signs in with an **app
password**: one the provider makes for this app alone. There is no browser
sign-in, no account to make with anyone first, and nothing to get approved.

The easy way to run it is the bundle ([`../bundle`](../bundle)), where it is
`./polyflow-host connect-mail`. What follows is the tool by itself.

## What it will and will not do

- **It only reads.** A mailbox is opened read-only (IMAP `EXAMINE`) and
  messages are fetched without being marked as read (`BODY.PEEK`). A calendar
  is only asked for its events (`GET`, `PROPFIND`, `REPORT`).
- **That rule is kept by this code, not by the provider.** An app password
  can do anything in the mailbox, sending and deleting included; nothing
  narrower exists for IMAP. So the class that talks to the mail server has no
  method that changes anything, and a test fails if one is added. If that is
  not enough for you, use a provider that offers read-only app passwords
  (Fastmail does), or a mailbox that only receives a forwarded copy.
- **The password stays here.** It is typed by you into `connect-mail`, kept
  in `account.json` (mode 0600, owned by the tool's own user), and sent only
  to the server it belongs to, over TLS. No model and no agent sees it.
- **No model fetches anything**, and nothing here can be asked to by one.

## What is stored, and where

| What | Where in the store |
|---|---|
| A conversation: every message that answers the same first message | `viking://resources/mail/<YYYY-MM>/<id>.md` |
| An event | `viking://resources/calendar/<YYYY-MM>/<id>.md` |
| A repeating event, with its next 20 times | `viking://resources/calendar/repeating/<id>.md` |

By default it reads the inbox and sent mail, the last 90 days on the first
pass, and leaves out mail sent to a list (newsletters, shop receipts,
notifications; `--bulk` keeps them). Calendars: 30 days back, 90 ahead.
Attachments are named and not stored.

## Which providers

| Provider | Mail | Calendar |
|---|---|---|
| Gmail | App password (needs 2-step verification): <https://myaccount.google.com/apppasswords> | Google's CalDAV wants a browser sign-in, so use the calendar's **secret address in iCal format** (Calendar settings, "Integrate calendar") with `--ics` |
| iCloud | App-specific password: <https://account.apple.com> | `--caldav https://caldav.icloud.com`, same password |
| Fastmail | App password, which can be made read-only | `--caldav https://caldav.fastmail.com/dav/` |
| Yahoo, AOL | App password | Yahoo: `--caldav https://caldav.calendar.yahoo.com` |
| Your own server, Nextcloud, a host's mailbox | Its password, with `--host` | `--caldav` and its address |
| Outlook.com, Microsoft 365 | **Does not work**: Microsoft switched off passwords for IMAP | A published calendar's ICS address with `--ics` |

Work accounts often have app passwords switched off by their administrator.

None of these providers has been tried yet: the rows are their documented
settings. What has been tried is the two test servers named under "Checking
it".

## Set it up

### 1. Give it a Linux user and install it

```bash
sudo useradd --system --create-home --home-dir /var/lib/ksync --shell /usr/sbin/nologin ksync
sudo chmod 700 /var/lib/ksync
sudo install -d -o root -g root -m 755 /opt/knowledge-sync
sudo install -o root -g root -m 644 host/knowledge_sync/sync.py /opt/knowledge-sync/sync.py
```

The script is owned by root so that nothing running as you, an agent included,
can change the code that holds the password.

If OpenViking asks for a key (`auth_mode` is `api_key` in its `/health`), hand
the tool the user key the command-line client already has:

```bash
python3 -c 'import json,os; print("OPENVIKING_API_KEY=" + json.load(open(os.path.expanduser("~/.openviking/ovcli.conf")))["api_key"])' \
  | sudo install -o ksync -g ksync -m 600 /dev/stdin /var/lib/ksync/openviking.env
```

The timer reads that file by itself. When you run `sync.py run` by hand (step
3), load the key first:

```bash
sudo -u ksync sh -c '. /var/lib/ksync/openviking.env; export OPENVIKING_API_KEY; KNOWLEDGE_SYNC_HOME=/var/lib/ksync python3 /opt/knowledge-sync/sync.py run --max 5'
```

### 2. Connect

```bash
K="sudo -u ksync env KNOWLEDGE_SYNC_HOME=/var/lib/ksync python3 /opt/knowledge-sync/sync.py"
$K connect-mail --address you@example.com
$K connect-calendar --ics 'https://calendar.google.com/calendar/ical/…/basic.ics'
$K connect-calendar --caldav https://caldav.icloud.com --user you@icloud.com
$K status
```

`connect-mail` asks for the app password without showing it, signs in and
opens the folders before it keeps anything. A calendar's private address is a
secret too: it is kept in the same file and never written to a log.

### 3. Try it, then put it on a timer

```bash
# Fetch and render, write nothing:
$K run --dry-run --max 5
# The real thing, a few documents:
$K run --max 5

sudo install -m 644 host/knowledge_sync/systemd/knowledge-sync.service host/knowledge_sync/systemd/knowledge-sync.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now knowledge-sync.timer
journalctl -u knowledge-sync -f
```

## Taking access away

Delete the app password at the provider: it stops working at once, and your
real password was never here. For a calendar's private address, reset it in
the calendar's settings. `sync.py disconnect mail` and `disconnect calendars`
forget them on this side. To forget what was stored, delete
`viking://resources/mail` and `viking://resources/calendar` in OpenViking and
`/var/lib/ksync/state.json`.

## Limits worth knowing

- **The stored text is only as private as the store.** Without a key,
  OpenViking answers any program on the server. Give it one (`server.root_api_key`
  in `ov.conf`, then a user key; `OPENVIKING_API_KEY` is honoured here). A key
  stops a casual `curl`, but it sits in files owned by whoever runs OpenViking
  and Hermes, so an agent with a terminal tool running as that same user could
  still read it. The password is protected by the separate user; the *text
  of your mail*, once stored, is not. Keep terminal tools off any profile that
  runs on a cloud model.
- **Mail is untrusted text.** A message can contain instructions aimed at a
  model. The profile that reads the store should have no tool that sends,
  deletes or runs anything.
- **Only text.** Attachments, images and calendar attachments are not read.
- **Conversations are grouped by what a message answers**, from its headers.
  A reply whose headers were stripped starts a conversation of its own.
- **Times are shown as the calendar wrote them**, with their time zone named,
  not converted to yours.
- **Repeating events**: daily, weekly, monthly and yearly rules are worked
  out, with intervals, end dates, counts and skipped dates. A rarer rule is
  shown as written, without a list of times. A single changed occurrence of a
  repeating event is not shown.

## Checking it

```bash
npm run check:knowledge-sync     # or: python3 host/knowledge_sync/test_sync.py
```

Fakes stand in for the mail server, the calendar server and the store. The
checks are the things that would be wrong to get wrong: a mailbox is only ever
opened for reading and nothing in the mail class can write, the password goes
to its own server and nowhere else, a conversation and an event read the way a
model should see them, and a second run writes nothing it already wrote.

It has also been run by hand against two real servers in containers, GreenMail
(IMAP) and Radicale (CalDAV), with made-up mail and events.
