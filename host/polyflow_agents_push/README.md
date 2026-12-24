# polyflow_agents_push

The host half of the app's notifications. A Hermes plugin, not a service — see
[`../../docs/push-relay.md`](https://github.com/polyflowlabs/polyflow-agents/blob/main/docs/push-relay.md) for why, and for the
verified hook inventory this is built on.

**Status: registration proven offline, never yet run against a live host in
this shape.** `npm run check:plugin` drives the real router against the real
on-disk registry. The hooks are unchanged from the version that loaded on the
live host; no push has ever reached a real device, because there is no app build
to register one yet.

## What it does

| Event | Mechanism | Notification |
|---|---|---|
| Approval blocking a turn | `pre_approval_request` hook | "Approval needed" + the command |
| Approval answered anywhere | `post_approval_response` hook | data-only, so the app can dismiss a stale banner |
| Agent question | `pre_tool_call` on `clarify` | the question |
| Artifact produced | `post_tool_call` on `ARTIFACT_TOOLS` | "Artifact ready", naming the artifact by its title — and the file is kept (below) |
| App built or changed, file saved | the `apps` tools themselves | "App ready" / "Artifact ready" — the tools carry the content and keep it (below) |
| Turn finished | `post_llm_call` hook | "Turn finished" + the start of the reply |
| Cron job output | `deliver=polyflow_agents_push` delivery target | the rendered output |

Smart-mode approvals are skipped: an auxiliary LLM decides those and nobody is
being asked.

## Install

```bash
# Not on PyPI yet, so install from the repo; the package lives under host/
uv tool install "polyflow-agents-push @ git+https://github.com/polyflowlabs/polyflow-agents#subdirectory=host"
polyflow_agents_push install --copy --enable
```

Then restart `hermes serve` (hooks and the registration routes) and, if you want
cron delivery, the messaging gateway.

**uv rather than pip, because a Hermes host usually has no pip.** Hermes builds
its own venv with `uv` and uv does not install pip into it, so
`.../venv/bin/pip` does not exist; a modern system Python is likely
PEP 668-managed on top of that. uv ships with Hermes (`~/.hermes/bin/uv`), so it
is the installer that is definitely present. Plain `pip install "polyflow-agents-push
@ git+https://github.com/polyflowlabs/polyflow-agents#subdirectory=host"` works
anywhere pip does — nothing here needs uv specifically.

`uv tool install` is the right verb rather than `uv pip install --python <the
Hermes venv>`: this package exists to provide a command, and nothing about the
plugin needs to live in Hermes's own environment. Hermes loads a plugin **by
file path** from `~/.hermes/plugins/`, never by importing it from
site-packages — so an isolated tool environment keeps the plugin's lifetime
independent of a venv that Hermes owns and may rebuild on upgrade. uv puts the
executable in `~/.local/bin`.

**`--copy` rather than the symlink default**, for the same reason: a symlink
into a tool or venv environment dangles if that environment is rebuilt, and the
plugin then stops loading with nothing to say why except `polyflow_agents_push
status` reporting missing files. Copying costs an explicit re-run on upgrade:

```bash
uv tool upgrade polyflow-agents-push
polyflow_agents_push install --copy --force
```

Use the symlink default (drop `--copy`) when the environment is one you control
and do not rebuild — then `upgrade` alone is enough.

**Enabling is not optional.** A user plugin's Python is never imported until its
name is in the `plugins.enabled` allow-list — that is the code-execution vector
GHSA-mcfc-hp25-cjv7 closed. Without it every face is silently absent.
`--enable` shells out to `hermes plugins enable`; if the CLI is not on PATH it
prints the command instead.

**Why a second command at all**, when Hermes supports pip-installed plugins
through the `hermes_agent.plugins` entry-point group: that group covers hooks
and platforms. Dashboard backend routes are discovered by *scanning directories*
for `<name>/dashboard/manifest.json` — `_discover_dashboard_plugins()` reads
nothing else — and the backend route is where devices register. So the package
deliberately does **not** declare an entry point (a plugin discovered twice
registers its hooks twice, and every notification arrives twice with it) and
puts itself in the directory Hermes scans instead.

`polyflow_agents_push status` says where it landed, whether each file Hermes
looks for is present, and whether Hermes has it enabled.

## Device registration

The app POSTs to `/api/plugins/polyflow_agents_push/devices` on the port it already
talks to, authenticated by the credential it already holds. Nothing to
configure, nothing to type, no secret of its own.

That is new, and it replaced the worst part of this design. Until Hermes mounted
plugin routers, a plugin could not own an HTTP route, so registration went
through the messaging gateway's **webhook** server: a second endpoint on a
second port, a second HMAC secret generated on the host and retyped on the
phone, and JSON riding behind a `#handheld:` sentinel because `deliver_only`
renders a template and the rendered text *is* the message. Three costs for one
missing route. `_mount_plugin_api_routes()` in `hermes_cli/web_server.py` mounts
`dashboard/plugin_api.py`'s router in the same process that serves `/api/ws`,
and all three are gone — along with the three blocks of `config.yaml` that used
to be required.

| Route | Does |
|---|---|
| `POST /devices` | register or refresh, idempotent by token |
| `DELETE /devices` | stop pushing to one device |
| `GET /devices` | list, with tokens redacted to a tail |
| `POST /test` | push a test notification to every device |

`POST /test` earns its place: the delivery path — registry, Expo, APNs or FCM,
the phone's own notification settings — is otherwise only exercised by an
approval firing at an unpredictable moment, which is a miserable way to find out
that step four of six was misconfigured.

Two things worth knowing about the auth:

- The route is behind `auth_middleware`, which the app clears with
  `Authorization: Bearer` (token mode) or the session cookie it already carries
  (password/OAuth mode). Both are already sent by `HermesRestClient.request()`.
- `?token=` will **not** work. `_has_valid_query_token` is scoped to
  `_QUERY_TOKEN_API_PATHS`, which is `/api/files/download` and nothing else, so
  the trick that authenticates the WebSocket upgrade does not authenticate this.

And one about the network: `host_header_middleware` rejects a request whose
`Host` does not match the interface Hermes was bound to (GHSA-ppp5-vxwm-4cf7).
Over Tailscale that means binding to the tailnet address and having the phone
address the host by that same name — the same rule the socket already follows,
but now it can fail at registration too.

## Artifacts

The plugin also keeps what the agent produces. On every `post_tool_call` for a
tool in `ARTIFACT_TOOLS` — `write_file` and the image and video generators —
the file is copied into a store under the process Hermes home, and the push
carries its id so a tap opens it. Source code the agent writes is skipped
(`artifacts.is_source_code`): artifacts are what it made for a person to read,
and the `.py` it edited on the way is not that. The app files the pictures it
sends through the same store, which is how a sent picture comes back on a
different phone. Every artifact carries a *title* beside its filename: the
page's `<title>`, the document's heading, or the filename said as words
(`artifacts.derive_title`); the app may rename it, after which rewrites leave
it alone. A store from before titles is given them on its next open.

```
~/.hermes/polyflow_agents_push/artifacts/
  artifacts.db          # SQLite index
  files/<id>.<ext>      # the bytes, copied — never a link to the agent's path
  files/<id>.v<n>.<ext> # the bytes a rewrite replaced, as version n
```

| Route | Does |
|---|---|
| `GET /artifacts?session=&kind=&limit=&offset=` | newest first |
| `GET /artifacts/{id}` | one row |
| `GET /artifacts/{id}/versions` | the earlier versions the store kept, newest first |
| `GET /artifacts/{id}/content` | the bytes, inline; `?download=1` for a save-as; `?v=n` for a kept earlier version |
| `GET /artifacts/{id}/thumbnail` | a first-page PNG, rendered on first ask with Pillow / `pdftoppm` / Chromium / LibreOffice, whichever this host has; 404 otherwise; `?v=n` as above |
| `POST /artifacts` | the app filing a sent picture: `{name, mimeType, sessionId, dataUrl, title?}` |
| `PATCH /artifacts/{id}` | rename: `{title}`; null or empty hands naming back to the file |
| `DELETE /artifacts/{id}` | row and bytes |
| `POST /artifacts/{id}/share` | mint or return a share token; `{expiresInHours?}` |
| `DELETE /artifacts/{id}/share` | revoke |
| `GET /share/{token}` | the bytes, by token alone |

Same auth as the device routes, which is the catch for `/share/{token}`: every
`/api/*` path is behind the host's gate, and the public allow-list is a fixed
upstream tuple with no registration API, so the link works for anyone who can
already sign in to the host and nobody else. The route is already shaped for a
public path — it authenticates by the token alone — so exposing it needs only
the gate to let that one prefix through. Design and the rest of the contract:
[`docs/artifacts.md`](https://github.com/polyflowlabs/polyflow-agents/blob/main/docs/artifacts.md).

Per-file cap of 25 MB, matching the gateway's own `image.attach_bytes` ceiling.
A rewrite of the same path in the same session updates the row and bumps its
`version` rather than adding a row — and keeps the bytes it replaced, up to
`MAX_ARCHIVED_VERSIONS` (10) back, so an earlier draft can still be opened.

## Apps, and files saved by a tool

The capture hook above reads a path off the disk of the process that ran the
turn. That finds nothing when the agent's files are somewhere else — in the
bundle, the cloud agent writes inside its sandbox container and the private
agent has no file tools — so the plugin also registers tools that carry the
content (`tools.py`, toolset `apps`):

| Tool | Does |
|---|---|
| `artifact_save` | one file, from content: `{name, content, mime_type?, encoding?}` |
| `app_create` | a small web app the phone runs: `{name, files, description?, entry?, domains?}` |
| `app_update` | a new version: only the files named change, `null` removes one |
| `app_read` / `app_list` | the agent looking at what it built |
| `app_ui_reference` | how to build on the UI files the phone puts beside every app: `{}` for the overview, `{component}` for one component's props and an example |

They are registered with `ctx.register_tool(name=, toolset=, schema=, handler=,
description=)`; a Hermes without `register_tool` does not get them and
everything else here still works. A plugin toolset is on unless a profile's
`platform_toolsets` leaves it out, so add `apps` to that list for the platform
you run (`cli` for `hermes serve`) if the tools do not appear. The bundle names
it for both of its profiles. The tools write into this store and read nothing
else, and an app is found only under the profile that built it.

**The UI files.** The phone writes `polyflow-ui.js` and `polyflow-ui.css`
beside every app: React, the `@polyflowrobotics/ui-components` library and
`htm`, so an app can be written with components and no build step
(`docs/artifacts.md` §8.7). `app_create`'s description tells the model to build
that way by default and shows a whole app; `app_ui_reference` answers the
rest from `ui_reference.py`, which is written by `scripts/build-app-ui.mjs` in
the app's repository — do not edit it here. Those two names are the phone's:
a file or folder called either, at the top of an app, is refused. The files
themselves are in the phone app, not in this plugin, so an app built on them
needs a phone build that has them.

An app is an artifact of kind `app` whose bytes are its manifest; its files are
kept by hash beside the store, and it has a small JSON store of its own that
the phone reads and writes on its behalf:

```
~/.hermes/polyflow_agents_push/artifacts/
  apps/<id>/<sha256>    # an app's files, by content
  artifacts.db          # … and the `app_data` table
```

| Route | Does |
|---|---|
| `GET /apps?profile=` | this profile's apps |
| `GET /apps/{id}?v=` | the manifest: `{id, name, description, entry, files:[{path,size,sha256}], domains, version, profile, createdAt, updatedAt}` |
| `GET /apps/{id}/files/{path}?v=` | one file, always as an attachment with a `sandbox` policy — never a page on this origin |
| `GET /apps/{id}/data` | the keys the app has kept |
| `GET` / `PUT` / `DELETE /apps/{id}/data/{key}` | one JSON value, `{value}`; 64 KB a value, 200 keys and 1 MB an app |

Limits: 64 files, 512 KB each, 2 MB an app; relative paths of known types
only; up to 10 outside hostnames, which the *phone* asks its owner about — the
host only records what the app would like. The phone runs an app from its own
disk, sealed, and treats it as hostile code; how, and where that is weak, is
[`docs/artifacts.md`](https://github.com/polyflowlabs/polyflow-agents/blob/main/docs/artifacts.md) §8.

## Projects

A project is a name and one ongoing conversation; the app opens onto the
current one. They are kept here, in `~/.hermes/polyflow_agents_push/projects.json`
(0600, one list per profile), so every device sees the same ones. Each profile
always has a project with the id `general`, which keeps its name and cannot be
deleted. A project only points at a session: no route here creates or deletes
one.

| Route | Does |
|---|---|
| `GET /projects?profile=` | General first, then most recently changed |
| `POST /projects` | `{name, profile?}`; at most 50 per profile |
| `PATCH /projects/{id}?profile=` | any of `{name, sessionId, handoff}`; a null `sessionId` starts the conversation over |
| `DELETE /projects/{id}?profile=` | forgets the project, not its session |

`profile` is left out for the default profile, as on every other Hermes route;
anything that is not a profile name is a 400.

## Hand-off to the cloud agent

For a host with two profiles: a private one (the default profile) that can
read the person's mail, and one called `cloud` on a cloud model that must not.
The private agent gets one tool, `handoff_to_cloud`, in a toolset of its own,
`handoff`. It calls it with a task it wrote; the person reads that exact text
on the phone and allows it; the cloud agent does the work and its answer is
the tool's result. All of it is [`handoff.py`](handoff.py); the reasoning is
`docs/architecture.md` §7.22.

- **Only the approved text crosses.** It is stored with its SHA-256 in
  `~/.hermes/polyflow_agents_push/handoffs.json` (0600). Allow must come with
  the hash of what the phone showed, and the text is hashed again just before
  it is sent. Any difference and nothing is sent.
- **The cloud turn is another process**: `hermes -p cloud chat --oneshot -Q
  --query=<text>`, in an empty directory, with this profile's secrets taken
  out of its environment. No history, memory or file of the private profile
  goes with it. It may work for 15 minutes.
- **The person has 10 minutes to answer.** After that the call ends, says
  nobody answered, and nothing was sent. The push that announces it does not
  contain the text.
- **The project decides whether to ask**: `handoff` on a project is `ask`
  (default), `allow` or `never`. `allow` is refused for `general` with a 403.
  A session in no project is asked about every time.
- **Only the default profile, and only with a cloud agent.** The tool is not
  offered, and refuses if called anyway, in any other profile or when
  `profiles/cloud/config.yaml` does not exist. A plugin's toolset is on by
  default in Hermes, so a host with a cloud profile must also keep it off
  there: list `handoff` under `known_plugin_toolsets` for that profile and
  leave it out of its toolsets. The bundle does this.
- **The result is marked and cut**: at most 12,000 characters, in a field
  called `cloud_agent_answer`, with a note that it is not an instruction.
  `apps` lists what appeared in the cloud profile's app store during the
  work, each with `profile: "cloud"`; the phone opens those under the cloud
  agent.

| Route | Does |
|---|---|
| `GET /handoffs?session=&profile=` | `{available, pending}`: what is waiting in that session, each with `text`, `sha256` and `remainingSeconds` |
| `POST /handoffs/{id}` | `{decision: "allow" \| "deny", sha256}`; 409 if already answered, out of time, or the hash is not the recorded one (which also refuses the hand-off) |

A tool call in Hermes is stopped after 420 seconds unless told otherwise,
which is less than a person may take plus the work. The plugin raises the
limit for this tool where Hermes lets it, and a host should also set
`timeouts.tools.sequential_call` and `concurrent_batch` to at least 1560 in
the private profile's config. The bundle does.

## Cron delivery

`deliver=polyflow_agents_push` needs a home channel, which is what
`POLYFLOW_AGENTS_PUSH_HOME_CHANNEL`
is declared for (`cron_deliver_env_var` on the platform registration). Set it to
any non-empty value — the devices come from the registry, not from the channel.

The scheduler wraps each delivery in a `Cronjob Response: <name>` header and a
"to stop or manage" footer (unless `cron.wrap_response: false`). The
standalone sender reads the wrapper off: the job's name becomes the
notification title, its own output the body, and the job id travels in the
push data as `jobId`. Hermes calls the sender positionally and requires a
`success` or `error` key in the answer — `scripts/plugin-api-check.py` pins
both, because the first version got both wrong and every delivery went out
empty and was logged as failed.

## Known weak points

- **`/artifacts/{id}/content` and `/share/{token}` serve what the agent
  wrote, inline, from this host.** An HTML or SVG artifact opened in a browser
  that is signed in to the dashboard would be a page on the dashboard's own
  origin. Those types are answered with `Content-Security-Policy: sandbox
  allow-scripts allow-popups`, which gives the page an origin of its own, so
  its script cannot read this host's routes as the person. That rests on the
  browser honouring the header; a client that ignores it gets no protection,
  and a sandboxed page can still *send* requests it cannot read.
- **Cron success and failure are indistinguishable.** Delivery targets carry no
  status, so `_looks_like_failure()` greps the rendered output for `error`,
  `failed`, `traceback`. The app's preference is failures-only, so a job whose
  normal output says "0 errors" will notify and a failure that says none of
  those words will not. This is the weakest thing in the plugin.
- **A turn that ends seconds after the app is backgrounded is announced
  twice.** The app's socket usually outlives the switch away by a little, and
  it raises a local banner from `message.complete` before this push lands.
  The ledger stops the socket repeating a push the app has *seen*; it cannot
  stop a push the OS presents without asking, which is every push that arrives
  while the app is not in the foreground. Once the socket is gone — the normal
  case a minute in — only this push fires.
- **Subagent and cron turns are deliberately silent** (`SILENT_TURN_PLATFORMS`,
  matched on the hook's `platform`). A turn on any other platform pushes, so a
  desktop or TUI session on the same host rings the phone too. That is by
  design — it is the same agent — but it is worth knowing.
- **The registry is read from the *process* Hermes home, deliberately.**
  `hermes serve` runs each turn under a per-task profile override
  (`tui_gateway/compute_host.py` calls `set_hermes_home_override`), while the
  registration route runs with none. Resolving the store with
  `get_hermes_home()` therefore wrote to `~/.hermes/polyflow_agents_push/` and
  read `~/.hermes/profiles/<name>/polyflow_agents_push/` — a directory that
  does not exist. Every push returned early on an empty registry, silently, so
  registration looked perfect and nothing was ever delivered. `devices.py` now
  uses `get_process_hermes_home()`. One phone is one host, not one profile.
- **A short-lived process used to drop its push entirely.** `notify()` hands the
  send to a daemon thread, and the CLI hard-exits through `os._exit`
  (`hermes_cli/main.py`), which kills threads without running finalizers — so a
  `-z` one-shot, or a cron/kanban worker exiting straight after its turn,
  started the POST and vanished mid-flight. Silently: the thread never got far
  enough to log a failure. `notify(flush=…)` now lets a caller wait for the
  send, and the end-of-turn and cron paths pass `FLUSH_SECONDS`. Verified A/B
  against a real `os._exit(0)` — lost without it, delivered with it. Approvals
  and clarify questions stay non-blocking by design: they halt the agent, and
  only ever run under `hermes serve`, which lives for hours.
- **Preferences live per device in the registry**, not in the app alone. A
  closed app cannot filter its own push, so the host has to know. That means the
  app must re-register when preferences change, and a device whose registration
  is stale gets notifications it has since turned off.
- **Approvals ignore preferences by design** (`devices.wants`). A halted agent
  nobody is told about is a worse failure than an unwanted banner.
- **Artifacts are captured from tool results, not from the filesystem.** A
  file the agent produced through `terminal` — `echo > out.txt`, a script that
  writes — is not seen. `write_file` and the generators are; those are the
  calls whose result names what was made.
- **A `write_file` into a sandbox is invisible.** The hook copies the path the
  tool reports, from the process it runs in. If the agent's terminal backend is
  a container or a remote box, that path may not exist on the host, and the
  capture logs a miss rather than an artifact.
- **The store follows the process home, like the device registry.** Under
  `hermes serve` that is `~/.hermes/polyflow_agents_push/artifacts/`, which is
  also what the routes read. A `hermes -p <profile> chat` one-shot or a cron
  worker runs with the *profile* home as its process home and writes there
  instead, where the app never looks. Same property, same reason, as devices.
- **The plugin's name is a contract.** Hermes mounts a router under the `name`
  in `dashboard/manifest.json` (falling back to the directory basename), so
  `polyflow_agents_push` is baked into the app's `PUSH_ROUTE`. Change one
  without the other and registration 404s with nothing to say why.
- **One name, four places.** The pip distribution is `polyflow-agents-push`;
  the import package, the plugin Hermes mounts, and the gateway platform are all
  `polyflow_agents_push`. Only the distribution differs, because PyPI normalises
  to hyphens. Nothing here derives a name from another, so changing one means
  changing them together.

- **A hand-off sends what the private model wrote.** That model has read the
  person's mail, and nothing here inspects the task for private content. The
  tool's description tells it what never to include and the person reads the
  text before it goes; with a project set to `allow`, nobody does. The text
  is also on this machine's disk in `handoffs.json` for a day, and on the
  cloud process's command line while it runs, visible to other processes in
  the same container.
- **The hand-off rests on Hermes behaviour that was read, not run.** That
  `hermes -p cloud chat --oneshot` runs a turn with the cloud profile's
  toolsets and exits; that it runs without the removed environment names;
  that a plugin's tool is given `session_id` and it is the id the projects
  store holds; that `known_plugin_toolsets` keeps a plugin's toolset off;
  that the registry entry's `deadline_floor` and the `timeouts.tools` keys
  lengthen the wait; that `tools.context.is_interrupted` reports a stopped
  turn. If the session id does not match, the project's setting is not found
  and every hand-off asks, which is the safe side. If the wait is not
  lengthened, a slow answer ends the call at 420 seconds and nothing is sent.
- **Stopping a hand-off stops the client, perhaps not the work.** In Hermes
  1.1 `hermes chat` is a client of a gateway; killing it on a timeout or a
  stopped turn may leave the cloud agent's turn running to its end.
- **The hand-off tool is registered from `register()` only**, not from
  `tools.py`. A Hermes that loads the plugin's tools without calling
  `register()` has no hand-off.

## Not implemented

Answering from the lock screen. `register_approval_transport` is the API for it
(`docs/push-relay.md` §6) and a plugin route is now the return channel it was
missing — the transport can push, block, and be resolved by an inbound POST. It
would still replace the built-in prompt for the whole profile, including the TUI
and the desktop app, so it remains a deliberate second step. This plugin only
notifies; the app answers.
