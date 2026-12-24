# Artifacts — what the agent produced, kept where the phone can reach it

**Status:** built, proven offline (`npm run check:plugin`, `npm test`) and
in use. On the live host the routes mount, the hooks register in `hermes
serve`, and real turns have filled the store — `write_file` reports and pages,
generated images, and pictures sent from the app — with versions kept on
rewrite (§4.2) and titles derived and backfilled (§4.3, deployed 2026-09-12).

Apps (§8) are the exception to that status line: built and tested offline,
and **not yet run on a device or against a live host**.

An *artifact* is a file that passed through a conversation: something the agent
wrote or generated, or an image the phone sent it. Hermes has no such noun —
upstream there is only tool output, and an uploaded image survives only as an
`@image:<host path>` reference in the transcript (`architecture.md` §7.2). This
document is the contract between the host plugin that keeps them and the app
that shows them.

## 1. Why

Three things the app could not do before this, in the order they hurt:

1. **Find what the agent made.** A file written by `write_file` or an image from
   `image_generate` exists on the host's disk under whatever path the agent
   chose, and the only trace in the app is a tool card. There was no list, no
   preview, and no way to get the bytes onto the phone.
2. **See a sent image again.** The host stores an attachment under its own
   filename and serves no endpoint to read it back, so a reopened session showed
   a name-only chip for every picture this device had not kept a copy of — and
   *only ever* this device, since the copy lived in `attachment-cache.ts`.
   Another phone, or the same phone after a reinstall, saw nothing.
3. **Hand something to someone else.** A generated report or image had no route
   off the host except the agent pasting it into a reply.

## 2. The shape

```
hermes serve ──post_tool_call──► adapter.py ──► artifacts.py (store)
                                                   ▲            │
app ── POST /artifacts (sent images) ──────────────┘            │
app ◄── GET /artifacts, /artifacts/{id}/content ────────────────┘
anyone ◄── GET /share/{token}  (see §5 for what "anyone" means today)
```

Same plugin, same store pattern as devices: **one host, one store**, under the
*process* Hermes home (`devices._hermes_home()`), because a hook fires under a
per-task profile override and the route runs with none — the device registry
learned that the hard way (plugin README, "Known weak points").

```
~/.hermes/polyflow_agents_push/artifacts/
  artifacts.db          # SQLite, WAL. The index, and the versions a rewrite replaced.
  files/<id>.<ext>      # The bytes, copied — never a link to the agent's path.
  files/<id>.v<n>.<ext> # The bytes version n had, kept when a rewrite replaced them (§4.2).
```

SQLite rather than the registry's JSON-with-atomic-replace: the hooks fire from
`hermes serve`'s worker threads, cron and kanban workers are separate processes,
and the app writes through the route. A JSON document under that many writers
is a lost-update waiting to happen; SQLite's locking is the cheapest correct
answer and it is stdlib, so the plugin stays dependency-free.

**Titled, not just named.** `name` is the filename, and the key a rewrite is
matched on; `title` is what a person calls the thing (§4.3) — read off the
file where it says, made from the filename where it does not, and replaceable
by hand. Everywhere the app labels an artifact, the label is the title.

**Copied, not linked.** The agent may overwrite or delete the file it wrote a
minute later. An artifact is the snapshot the conversation produced. A rewrite
of the same path in the same session *updates* the artifact in place and bumps
its `version`, so the list does not fill with twelve revisions of one file —
and keeps the bytes it replaced (§4.2), so the revision before is still there
to read.

## 3. What is captured

| Source | Trigger | What is stored |
|---|---|---|
| `write_file` | `post_tool_call` hook, in the process that ran the turn | the file at `args.path` (or `result.resolved_path`), if it exists, is under the size cap, and is not source code |
| `image_generate` / `image_gen` / `video_gen` and kin | same hook | every `url` / `image` / `video` in the result: a local absolute path is copied, an `http(s)` URL is fetched (10s, size-capped) |
| A picture the phone sent | the app, after `prompt()` returns the host's filename | the downscaled bytes the phone actually uploaded, under the host's name |

**Code is not an artifact.** An artifact is something the agent produced for a
person to look at — a report, a page, a picture, a spreadsheet. A coding task
writes dozens of source files on the way to its result, and none of them is
that; a store that filed each one would bury the report under the `.tsx` files
that built it. So a `write_file` whose kind would be `code` (`is_source_code`,
the same judgement `record` uses for `kind`) is logged and skipped. Data files
— a CSV, a JSON export — are kept, since those are as often the deliverable as
the plumbing. The `code` kind stays in the taxonomy for rows stored before this
rule.

An agent can also hand the store a file directly, with the `artifact_save`
tool, or build an app with `app_create` (§8). Those carry the content in the
call, so they work where this hook finds nothing to copy: an agent whose files
are written in another container, or one with no file tools at all.

Nothing is captured from `terminal`, `patch` or `execute_code`. The bundled
`disk-cleanup` plugin shows the terminal-output path-grep pattern is workable,
but it produces guesses; a file the agent explicitly *wrote* is a fact.

The hook never blocks the agent: the copy happens on the same daemon-thread
path the push does, wrapped so nothing can raise into the tool loop.

### Size cap

25 MB, matching the gateway's own `image.attach_bytes` ceiling. Over that, a
log line and no artifact. A cap is preferable to a store that quietly grows by
gigabytes because an agent wrote a database dump.

## 4. The routes

Mounted under `/api/plugins/polyflow_agents_push/` like the device routes, behind
the same auth the app already clears.

| Route | Does |
|---|---|
| `GET /artifacts?session=&kind=&limit=&offset=` | newest first |
| `GET /artifacts/{id}` | one row |
| `GET /artifacts/{id}/versions` | the earlier versions the host kept, newest first (§4.2) |
| `GET /artifacts/{id}/content` | the bytes, inline; `?download=1` for attachment; `?v=n` for a kept earlier version |
| `GET /artifacts/{id}/thumbnail` | a first-page PNG, rendered on first ask (§4.1); 404 when nothing on the host can; `?v=n` as above |
| `POST /artifacts` | the app filing a sent image: `{name, mimeType, sessionId, dataUrl, title?}` |
| `PATCH /artifacts/{id}` | rename: `{title}`; `null` or empty hands naming back to the file (§4.3) |
| `DELETE /artifacts/{id}` | row and bytes |
| `POST /artifacts/{id}/share` | mint (or return) a share token; `{expiresInHours?}` |
| `DELETE /artifacts/{id}/share` | revoke |
| `GET /share/{token}` | the bytes, by token alone |

Both bytes routes answer with `Cache-Control: private, max-age=86400` and the
file's sha256 as the ETag, on the promise that the bytes for one id and
version never change. The app requests them as `…/content?v={version}` and
`…/thumbnail?v={version}` — originally only because the HTTP cache under
`fetch` (OkHttp on Android, NSURLCache on iOS) keys on the whole URL, and
without the version it answers a rewritten artifact with the previous file
for the rest of the day. Since §4.2 the host reads `v` too: absent, or the
current version, is the artifact; an earlier one is served from what was
kept, and 404s when it was not — never the current bytes under an old
number, which that same cache would then keep for a day as that version.

One row:

```json
{
  "id": "a1b2c3…",
  "name": "report.md",
  "title": "Findings from the scrub",
  "titleCustom": false,
  "kind": "document",
  "mimeType": "text/markdown",
  "size": 4312,
  "sessionId": "20260907_132822_3b37eb",
  "origin": "agent",
  "tool": "write_file",
  "sourcePath": "/home/greg/report.md",
  "createdAt": 1757250000000,
  "updatedAt": 1757250000000,
  "version": 1,
  "share": { "url": "http://host:9119/api/plugins/polyflow_agents_push/share/…", "expiresAt": null, "createdAt": 1757250100000 }
}
```

### 4.1 Thumbnails

A card in the chat should look like the thing it opens, and a phone cannot
rasterise a PDF or a Word file. The host can, with tools it very likely has:

| Kind | Renderer | Absent → |
|---|---|---|
| image | Pillow | 404; the app draws the picture itself |
| PDF | `pdftoppm`, first page | 404; glyph |
| HTML | headless Chromium screenshot (`POLYFLOW_ARTIFACT_CHROMIUM`, PATH, or Hermes's Playwright cache), else LibreOffice → PDF | 404; glyph |
| Word, Excel, PowerPoint, ODF, RTF, EPUB | LibreOffice → PDF → `pdftoppm` | 404; glyph |
| text, code, data | Pillow draws the first page in a monospace font | 404; glyph |

Rendered lazily on the first request, kept as `files/<id>.thumb.png` beside a
marker holding the sha it came from — a rewrite re-renders, a delete removes
both. A failed render is remembered for an hour so a broken file does not
cost a Chromium launch on every scroll. Renders run off the event loop, one at
a time per artifact. Every renderer is optional: the plugin still imports
nothing beyond the stdlib, and probes each tool when it is needed.

### 4.2 Versions

A rewrite used to overwrite: version 3 was the only version, and the two
drafts before it were gone the moment the agent wrote the third. Now the
bytes a rewrite replaces are copied to `files/<id>.v<n>.<ext>` first and
described by a row in `artifact_versions` — name, kind, MIME, size, sha,
tool, when they were written and when they were replaced. The same bytes
written again (a fresh timestamp, no new version) keep nothing.

`GET /artifacts/{id}/versions` lists them, newest first, each in the shape of
§4's row *at that version* — same `id`, the version's own `name`, `size`,
`mimeType`, `version`, `createdAt`/`updatedAt` (when those bytes were
written), `share: null`, the artifact's `title` (a title names the artifact,
not a draft of it — §4.3), plus `archivedAt` for when they stopped being
current. The current version is not among them; it is the artifact. That
shape is deliberate: everything in the app that draws, caches or opens an
artifact does so by `(id, version)`, so an earlier version is one it can take
unchanged — the bytes through `…/content?v=n`, the thumbnail (rendered and
cached on its own, under `<id>.v<n>`) through `…/thumbnail?v=n`.

**Bounded.** `MAX_ARCHIVED_VERSIONS` (10) per artifact; past that the oldest
kept version goes, bytes and thumbnail with it. Ten drafts back is further
than anyone looks, and an agent rewriting a file in a loop should cost the
store eleven files, not one per iteration. Versions written before this
existed were not kept, so an artifact at version 4 may list fewer than
three; the app says so when asked for one it cannot have. Deleting the
artifact deletes every kept version.

A re-sent picture under the same name is a rewrite like any other, and there
is no route to delete one version alone: the artifact is the unit.

### 4.3 Titles

`name` was the only label an artifact had, and it is the filename: fine for
`report.md`, less so for `q3-report-final-v2.md`, and no help at all for the
`generated-3f9a1c0b2d.png` this plugin names a data-URL generation or the
`upload_20260907_132822_1.png` the gateway files a sent picture under. So an
artifact also has a **title** — what a person calls it — and the app labels
it by that everywhere the filename used to stand in.

The host derives it when the bytes land, from what the file says about
itself first and its name second (`artifacts.derive_title`):

| File | Title from |
|---|---|
| HTML | `<title>`, else the first `<h1>`; tags stripped, entities unescaped |
| Markdown | a front-matter `title:`, else the first `#` heading |
| anything else | the filename: extension off, `-` and `_` to spaces, first letter up — `q3-report_final-v2` → `Q3 report final v2` |
| a data-URL generation (`generated-<sha>`) | `Generated image` |
| a gateway upload (`upload_<date>_<time>[_n]`) | `Sent picture` |

One line, whitespace collapsed, at most 120 characters, never empty. Only the
first 64 KB of a text file is read for it: a heading is at the top or it is
not the title.

**Renaming.** `PATCH /artifacts/{id}` with `{title}` sets it by hand and marks
the row `titleCustom`; from then on a rewrite changes the bytes and the
version but not the title. Until then, a rewrite re-derives — a report whose
heading changed is listed under its new heading. Sending `null` (or an empty
string) clears the custom title: the host reads the current bytes again and
answers with whatever they say, so the app can offer "back to the file's own
name" without ever knowing what that is. `POST /artifacts` takes an optional
`title` for the same reason, though the app does not send one today: the
gateway's upload name says nothing, and "Sent picture" is the honest title.

**Backfill.** Rows from before this existed have no title column. `_migrate`
adds the two columns the first time the new module opens the store and titles
every untitled row from its bytes — the report's heading, not just its name
— so an existing store comes up fully titled with nothing to run by hand.
The check is repeated on every open (one cheap miss when there is nothing to
do), so a row that lands untitled somehow is titled the next time anything
opens the database.

`kind` is derived from the MIME type and extension on the host, once, so every
client agrees on what is an image. `sessionId` is the **stored** id — the one
`/api/sessions` lists and the app opens a chat by — because that is what
`agent.session_id` carries in the hook (`push-relay.md` §4 on `post_llm_call`).

## 5. Sharing, and the honest limit

A share token is a random 128-bit string kept on the row, optionally expiring.
`GET /share/{token}` looks the artifact up by token (a unique index over 128
random bits; guessing is not a strategy), checks the expiry, and streams it
inline with `nosniff`. Revoking deletes the
token; the link dies.

**What the link does not do today: get past the host's auth gate.** Every
`/api/*` path on `hermes serve` is gated, and the exceptions are a hardcoded
upstream allow-list — `hermes_cli/dashboard_auth/public_paths.py` for exact
paths, `_GATE_PUBLIC_PREFIXES` in `dashboard_auth/middleware.py` for prefixes
— with no registration API a plugin can call (verified at ref `c86197e`). So a
share link works for anyone who can already authenticate to the host and for
nobody else. The plugin does not monkeypatch its way around that: the gate is
the host's security boundary and the same one that protects device
registration.

Two consequences shape the app:

- **"Share file" is the action that reaches outsiders now.** The app downloads
  the bytes over its own authenticated connection and hands them to the OS
  share sheet — AirDrop, Messages, Mail, Drive. That is a real file on the
  recipient's side, not a link that 401s.
- **"Copy link" is offered, labelled for what it is.** Useful between people who
  share a host (a household, a team on one tailnet) and as the contract for
  when the gate grows a hook. The copy on the screen says so.

The route is already the right shape for a public path: it authenticates by
the token alone and touches nothing else on the host, so exposing it needs only
the gate to let it through. An upstream `register_public_prefix()` — or a
reverse proxy that satisfies the gate for that one prefix — is the whole gap.

## 6. The app

- **Capability:** `artifacts: { store, share }`. True of the Hermes *kind*, like
  `push.register` — the route exists once the plugin is installed. A host
  without it answers 404, which the Artifacts screen reports as "not set up on
  this host" rather than as a failure.
- **Screen:** `/artifacts`, in the sidebar between Sessions and Scheduled. Grouped
  by day; images as tiles, everything else as rows labelled by title (§4.3).
  Filter by kind. A chat's header links to the same screen scoped to that
  session.
- **Detail:** `/artifacts/[id]`. The title as the heading, then preview,
  provenance — with the filename as a *File* row, since the title has taken
  its place up top — *Rename* (a row that becomes a text field in place;
  clearing it hands naming back to the file), *Open session*, *Share file*,
  *Copy link* / *Stop sharing*, *Delete*. For a type the sheet renders,
  a *View the page* / *View as formatted text* / *View as a table* / *View the
  PDF* row (and the page preview itself) opens the sheet from here. Below
  the provenance, **Earlier versions** — when the host kept any (§4.2): one
  row per version with its thumbnail, size, and when it was written and
  replaced. Each opens `/artifacts/[id]?v=n`: the same screen showing that
  version — its own preview, size and dates, *Share file* for those bytes —
  but no link, no delete and no version list, since those belong to the
  artifact, not to a draft of it, and a row back to the current one. A `v`
  the host has nothing for says why (never kept, or since let go) rather
  than showing the wrong bytes.
- **Preview sheet:** what can be shown as the thing it is opens in a sheet
  instead — half the screen, dragged up to all of it (`PreviewSheet`,
  `previewMode` in `ui/artifacts.ts`). HTML renders in a WebView from the
  cached file; markdown as prose through the chat's renderer; CSV and TSV as a
  table sized to its columns, the first 500 rows. A PDF takes the same sheet
  on iOS, whose WebView draws one; Android's has no viewer, so a PDF there
  keeps the detail screen and its share button. Everything else — plain text,
  code, images, Office files — is the detail screen. The sheet's heading is
  the title, and a long press on it renames, the way a scheduled job's
  does. The header also carries an info button opposite its
  close button: the sheet leaves and the detail screen arrives, so a page, a
  report or a table — the types the agent produces most — is never a dead
  end with no way to its provenance, its link, its versions or its delete.
- **In the chat itself:** each file the agent produced appears as a tile in the
  transcript, slotted by time under the work section that made it and above
  the reply that mentions it (`withArtifactRows` in `transcript-rows.ts`). The
  tile is the thing at its own proportions — the host's thumbnail (§4.1) via
  `ArtifactPreview`, which every tile in the app draws through, with nothing
  painted behind it — then the title and *Open*. A glyph stands in when the
  host could not render one. Several files from one stretch of work sit in a
  strip you scroll sideways. Tap to open the detail. The header's artifacts button carries a count, and opens
  the session-scoped list. The chat re-reads the session's artifacts when a
  producing tool settles and when the turn ends. Pictures the user sent are not
  carded: they already show in the user's bubble.
- **Bytes on the phone:** `platform/artifact-cache.ts`, keyed by server, id and
  version under the cache directory — the OS may evict it, and a miss is one
  download. Fetched with the app's own `fetch` so it carries whichever
  credential the host wants (bearer or cookie); an `<Image>` given a bare URL
  would carry neither on Android.
- **Sent images come back.** `session-stream.ts` files each sent picture to the
  host after `prompt()` names it, and a reloaded transcript resolves name-only
  images against the session's upload artifacts before falling back to the
  chip. The device cache is still consulted first — it is free.
- **Push:** the existing `artifacts` notification now carries `artifactId`, and
  tapping it opens the artifact rather than the session. Its body is the
  title — "Q3 report" reads on a lock screen the way `q3-report-final-v2.md`
  does not.
- **Older hosts:** a row without `title` (a plugin from before §4.3) is shown
  under its filename, as it always was; `renameArtifact` against such a host
  fails the way any missing route does.

## 7. Not done, deliberately

- No capture from `terminal` output (guessing, see §3).
- No de-duplication across sessions: the same file written in two sessions is
  two artifacts, because it was two events.
- No quota or eviction on the host beyond the per-file cap and the per-artifact
  bound on kept versions (§4.2). Delete is a route.
- No deleting one version on its own, and no restoring an earlier version as
  the current one: the agent's file is the agent's, and "make it like it was"
  is a thing to ask the agent, not the store.
- No title per kept version. A title names the artifact; a draft of it is
  listed by its version number and, when it differs, its filename.
- No title from a PDF's or an Office file's own metadata. Both carry one, but
  reading it means a parser the plugin does not ship; the filename is the
  agent's summary of the file and is what it gets.

## 8. Apps

An app is an artifact the agent *built to be used*: a few HTML, CSS and
JavaScript files that open full screen on the phone. A habit tracker, a
calculator, a small game, a dashboard over a public API. It sits in the
Artifacts list beside the reports and pictures, marked "App", and tapping it
runs it.

Everything in this section follows from one assumption: **an app is hostile
code.** It was written by a model, possibly after the model read something
written to steer it. The phone runs it anyway, so the phone gives it nothing it
could misuse: no address of the host, no cookie, no network, and one narrow way
to ask for anything.

Nothing in this section has been run on a device. §8.5 says what that leaves
unknown.

### 8.1 What the agent can build

The plugin registers six tools with Hermes (`tools.py`, toolset `apps`). They
*carry* the content, which is the difference from §3: the capture hook reads a
path off the disk of the process that ran the turn, and in the bundle that
finds nothing — the cloud agent writes inside its sandbox container and the
private agent has no file tools at all.

| Tool | Does |
|---|---|
| `app_create` | `{name, files, description?, entry?, domains?}` → a new app, version 1 |
| `app_update` | `{id, files?, name?, description?, entry?, domains?}` → a new version; files not named stay, a path set to `null` is removed, `domains` replaces the list |
| `app_read` | `{id}` → the manifest; `{id, path}` → one file's content |
| `app_list` | this agent's apps, newest first |
| `app_ui_reference` | `{}` → how to build on the UI runtime (§8.7); `{component}` → that component's props and an example |
| `artifact_save` | `{name, content, mime_type?, encoding?}` → an ordinary artifact from content rather than from a path; the same name in the same session is a new version of it |

A refusal comes back as `{"error": "…"}` in words the model can act on. The
tools write into the plugin's store and read nothing else: not the knowledge
store, not the environment, not a file outside the store (`test_bundle.py`
holds them to that), which is why both of the bundle's agents may have them.

Apps belong to the agent that built them. A row of kind `app` records its
profile, and every tool and route looks an app up under the caller's profile
and finds nothing under another: the cloud agent cannot list, read or change an
app the private agent made, and the phone's Artifacts list for one agent does
not show the other's apps.

**Enabling the tools.** A Hermes that predates `register_tool` simply does not
get them (the plugin's hooks and routes are unaffected). On one that has it, a
plugin toolset is on unless a profile's `platform_toolsets` says otherwise; the
bundle names `apps` explicitly for both profiles (`host/bundle/agent/start.py`).
On a hand-built host, add `apps` to the profile's toolset list for the platform
in use if the tools do not appear.

### 8.2 The manifest and the limits

An app is stored as an artifact whose bytes are its manifest, so it is listed,
titled, versioned (§4.2) and deleted like any other. The files themselves are
kept by content hash under `artifacts/apps/<id>/`; a kept version holds the
manifest that names its files, and a file no kept version names is removed.

```json
{
  "id": "7ea032778455c71a60a773d3",
  "name": "Habit tracker",
  "description": "Tick off daily habits.",
  "entry": "index.html",
  "files": [{ "path": "index.html", "size": 1840, "sha256": "…" }],
  "domains": ["api.open-meteo.com"],
  "version": 3,
  "profile": "default",
  "createdAt": 1766500000000,
  "updatedAt": 1766503600000
}
```

| Limit | Value |
|---|---|
| Files | 64 |
| One file | 512 KB |
| One app | 2 MB |
| Path | relative, `/`-separated, at most 6 deep and 100 long; letters, digits, `.`, `-`, `_`; no segment starting with a dot; no `..`, no absolute path, no backslash, no control character |
| Types | `html css js mjs json svg txt md` as text; `png jpg jpeg gif webp woff2 wasm` as base64 |
| Reserved | `polyflow-ui.js` and `polyflow-ui.css` at the top of the app, in any case, as a file or as a folder: the phone's own (§8.7) |
| Entry | one of the files, and an `.html` |
| Domains | 10; a hostname, optionally led by `*.`; lowercased; no scheme, port, path or credentials; no IP address; nothing local or private (`localhost`, `.local`, `.internal`, `.lan`, `.home`, `.corp`, `.arpa`, tailnet names, and the like) |
| Stored data | JSON; 64 KB a value, 200 keys and 1 MB an app; a key is 1–128 of letters, digits, `.`, `-`, `_`, `:` and does not start with `.` or `-` |

The host checks all of this when the agent builds. The phone checks all of it
again (`domain/apps.ts`, `apps/domains.ts`) and refuses a manifest whole if any
part fails: the host is where the agent lives, and an agent that found a way
around the host's checks must not have found a way around the phone's.

| Route | Does |
|---|---|
| `GET /apps?profile=` | this profile's manifests |
| `GET /apps/{id}?v=&profile=` | one manifest, current or a kept version |
| `GET /apps/{id}/files/{path}?v=&profile=` | one file's bytes. Always an attachment, with `Content-Security-Policy: sandbox; default-src 'none'` and `nosniff`: an app's page must never render on the host's own origin, where the host's cookies are |
| `GET /apps/{id}/data?profile=` | the keys the app has kept |
| `GET` / `PUT` / `DELETE /apps/{id}/data/{key}?profile=` | one value: `{value}` |

Deleting the artifact (`DELETE /artifacts/{id}`) removes the app, its files, its
kept versions and its data.

### 8.3 How the phone runs one

**From a folder, not from the host.** The phone fetches the manifest and the
files through its backend, with its own credentials, checks each file's size and
sha256 against the manifest, and lays them out in a folder under its cache
directory (`platform/app-cache.ts`). The web view is pointed at that folder.
It is never given a URL on the host, so there is no host origin for the page to
be on, no cookie it could send, and nothing in the page that names where the
host is. An app with one file that does not match its hash is not run.

**With a policy at the top of every page.** Each `.html` file is written out
with a content security policy as its first bytes (`apps/csp.ts`) — ahead of
anything the agent wrote, not "inside the head", since finding the head means
reading hostile markup. The policy allows the app's own files and nothing else:
no connections, no frames, no workers, no plugins, no form posts, no `<base>`,
no `eval`. An SVG with anything in it that could run is not written to the
folder at all, since opened as a document it would be a page without the
policy.

**With the UI runtime beside it.** After the app's own files, the phone writes
`polyflow-ui.js` and `polyflow-ui.css` into the folder from its own bundle
(§8.7). A file of the app's with either name is never fetched or written.

**With only the domains the person allowed.** A manifest *asks* for domains.
Before an app first runs, and again when a new version names a domain not yet
answered for, a sheet lists them, each with its own switch. Allowed ones are
added to the policy — `https` and `wss` only, for connections, pictures, media
and fonts, never for script. Refused ones are not in it. "Not now" answers
nothing and the app runs without. The answers are kept on the phone, per agent
and per app (`state/app-grants.ts`), never on the host: a host that could store
"allowed" would be an agent granting its own app the network. A domain that
would take in the host's own address is never offered.

For an app built by the host's primary agent — on Hermes the default profile,
the one that may read mail and notes — the sheet says what the two halves add
up to: an app that can ask that agent (§8.4) and reach an outside address is a
way out for private data.

**With nowhere to go.** Every navigation the web view reports is judged
(`apps/navigation.ts`). The app's own `.html` pages are allowed. A web link is
never loaded in the app; it is offered to the system browser after a question
that shows the whole address, at most one at a time, and not at all after three
refusals. Everything else — `javascript:`, `data:`, `blob:`, `file:` outside
the folder, `tel:`, another app's scheme, a frame — is refused. The screen also
watches where the web view says it *is*, and closes the app if that is ever
anything but one of its pages.

**With its own bar.** Close, the app's name and a menu (reload, permissions,
delete) are drawn by the phone above the web view, not over it, so a page
cannot cover them.

### 8.4 The bridge

A page has one way to reach anything: `window.polyflow`, injected before the
page's own script runs. Every call is a `postMessage` to the screen
(`app/apps/[id].tsx`), which parses it, checks it and counts it
(`apps/bridge.ts`) before anything reaches the backend. There is no host route
for an app to call; the phone does the calling.

| Call | Does |
|---|---|
| `polyflow.storage.get(key)` / `set(key, value)` / `remove(key)` / `keys()` | the app's own JSON store on the host (§8.2), which follows the app across phones |
| `polyflow.ask(prompt)` | one text answer from the agent that built the app |
| `polyflow.app.info()` | `{id, name, version, theme}` |
| `polyflow.close()` | closes the app |

The same script tells the page how the phone looks, before the page's first
byte and again whenever it changes: the theme as `data-theme="light"` or
`"dark"` on `<html>` (with `color-scheme` to match), and the edges under the
phone's own furniture as `--polyflow-safe-top`, `-right`, `-bottom` and
`-left`, in pixels. The top is always 0, since the phone's bar is above the
page. A `polyflowlook` event on `document` says when they change. What is sent
is one of two words and four whole numbers (`lookScript`), so there is nothing
in it for a page to have steered. Any page may style by these; the UI runtime
does so on its own.

A message is at most 80 KB, is acted on only if it came from one of the app's
own pages, and names one of exactly these methods with exactly these fields;
nothing else in it is read. At most 16 calls are in flight. More than 240
messages in a second ends the app's run. An error handed back to the page is
one of a few fixed sentences, never the host's own error text, which could name
the host.

**`ask`** goes to the same agent — the backend the app was loaded through — and
to no other. It runs in a conversation of the app's own, made the first time an
opening of the app asks and titled `App: <name>`; it is never the conversation
the person is in. That conversation stays in History, which is where a person
can read what an app has been asking. One question at a time, twenty per
opening, 8,000 characters a question, three minutes an answer. The bar shows
"Asking the agent…" while one runs. The agent is told, ahead of the app's
words, that an app is speaking and not the person. Nobody is watching the turn,
so an approval the agent stops to ask for is denied and a question it asks is
told there is no one to answer.

### 8.5 Known weak points

Stated plainly, because the isolation is the feature.

- **Nothing here has run on a phone.** The pure rules are tested (§8.6). How
  the two web views actually treat a `file:` page under this policy is not:
  whether `'self'` and `file:` behave as intended, whether the app's own
  sub-pages and assets all load, whether the after-the-fact check ever fires on
  a legitimate page. Expect the first run on a device to find something.
- **Android cannot give the web view one folder.** iOS is told the app's folder
  and can read nothing beside it. Android's web view has file access on or off;
  it is on, with `allowFileAccessFromFileURLs` and
  `allowUniversalAccessFromFileURLs` off, so a page cannot *read* another file
  with `fetch` — but it can name one in an `<img>` or `<script>` tag and learn
  whether it loaded, and a script file elsewhere in the app's sandbox that
  happened to be valid JavaScript would run. Other apps' run folders are
  deleted when a newer version is laid out, not when an app is closed.
- **Android answers a navigation by a deadline.** The web view asks the phone's
  JavaScript before following a link and takes no answer within 250 ms as yes
  (`RNCWebViewClient.shouldOverrideUrlLoading`). A page that left for a web
  address during a stall would be closed by the after-the-fact check, but the
  request — and whatever was in its URL — would already have gone. The flood
  limit on bridge messages exists to keep a page from causing the stall.
- **Android may hand over the microphone or camera.** The web view grants a
  page's capture request without a prompt when Polyflow itself already holds
  the permission, which it does for the microphone once voice has been used.
  The bridge script removes `navigator.mediaDevices` and the older entry points
  before the page runs, but a page can sometimes recover them from a fresh
  frame. iOS is told to deny. Closing this properly needs a native change to
  the web view's permission handler.
- **Some network paths are not a policy's to govern.** WebRTC and DNS
  prefetching are not covered by `connect-src` everywhere. The policy carries
  `webrtc 'block'` and the bridge script removes the constructors; both are
  best effort.
- **A link is a message.** An app can put data in a web address and ask to open
  it. The person is shown the address and must agree, but a long query string
  is not something people read.
- **A wildcard is as wide as it says.** `*.example.com` is every name under
  it. There is no public-suffix list on either side, so `*.co.uk` is refused
  only by the person.
- **`ask` reaches whatever the agent can reach.** An app of the private agent
  can ask it for something private and, with a granted domain, send the answer
  out. The sheet says so; nothing prevents it. The agent's note about who is
  speaking is advice to a model, not a wall. An app can also ask the agent to
  remember something, which outlives the app.
- **The bridge is only as honest as the messages' source.** The screen acts on
  a message only when the web view reports one of the app's pages as its
  origin. A frame inside the page would post under the same report; frames are
  forbidden by the policy and by the navigation rules, and that is what this
  rests on.
- **Modules, workers and `fetch` of the app's own files do not work**, because
  the pages are opened from disk. The tool descriptions say so. `mjs` and
  `wasm` are accepted as file types and are of little use until that changes.
- **The host trusts its own `session_id`.** `artifact_save` and the app tools
  record the session Hermes passes the tool handler. That this is the same id
  the phone knows the conversation by has been read in the source, not
  observed.

- **An app built on the UI runtime needs a phone that has it.** The host does
  not know what build the phone is. An app that links `polyflow-ui.js`, opened
  on a build from before §8.7, finds no such file and draws nothing. Update
  the phone before the host.

### 8.6 Where the rules are tested

`__tests__/unit/app-*.test.ts`: domain cleaning and matching (look-alike hosts,
credentials in URLs, ports, encodings, private names), the policy and its
placement in a hostile page, SVG screening, navigation, grant bookkeeping, the
bridge's parsing and limits (with the injected script run in a bare JavaScript
context), `ask`, and the manifest. `scripts/plugin-api-check.py` exercises the
host: the tools against a fake Hermes context, every limit, the per-profile
separation, the routes and the data store. `host/bundle/test_bundle.py` holds
the toolset lists and what `tools.py` may import.
`__tests__/unit/app-ui-runtime.test.ts` holds the UI runtime (§8.7).

### 8.7 The UI runtime

So that apps look alike, and like the rest of Polyflow, the phone puts a
component library beside every app: `polyflow-ui.js` and `polyflow-ui.css`.
An app links them and writes its interface with them. It is the default way
to build — `app_create`'s description says so and shows a whole app — and it
is optional: a page of plain HTML, CSS and JavaScript runs as before.

**What is in it.** One classic script and one stylesheet, built by
`scripts/build-app-ui.mjs` (run it with `node`; `--check` compares instead of
writing) and committed under `assets/app-ui/`:

| | |
|---|---|
| `@polyflowrobotics/ui-components` 0.1.0 | the components, from npm as published |
| React 19 and ReactDOM | what the components are written in |
| `htm` | markup without JSX or a build step |
| a chosen set of Font Awesome Free icons | for the components' `icon` props; the library exports none |
| `scripts/app-ui/entry.mjs`, `base.css` | the globals, the theme, four helpers, and a few layout classes |

`assets/app-ui/THIRD_PARTY.md` says whose code that is and under what licence.

**What a page gets.** Globals, set by the time the app's own script runs:

| Global | Is |
|---|---|
| `html` | `htm` bound to `React.createElement`: ``html`<${Button} onPress=${save}>Save<//>` `` |
| `React`, `ReactDOM` | React 19; `ReactDOM` is `{ createRoot, createPortal, flushSync }` |
| `PolyflowUI` | the library's exports |
| `PolyflowIcons` | icon definitions, `PolyflowIcons.trash` |
| `PolyflowApp` | `mount(App)`, `useStored(key, initial)`, `useOverlayState()`, `useToast()`, `useTheme()`, `version`, `versions` |

and classes: `pf-page`, `pf-stack`, `pf-row`, `pf-grow`, `pf-title`, `pf-muted`.
`useStored` is React state kept through `polyflow.storage` (§8.4).

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="polyflow-ui.css">
</head>
<body>
<div id="root"></div>
<script src="polyflow-ui.js"></script>
<script src="app.js"></script>
</body>
</html>
```

```js
const { Button, Card } = PolyflowUI;

function App() {
  const [count, setCount, ready] = PolyflowApp.useStored('count', 0);

  return html`
    <main class="pf-page">
      <${Card} className="">
        <div class="pf-title">${ready ? count : '…'}</div>
        <${Button} variant="primary" onPress=${() => setCount(count + 1)}>One more<//>
      <//>
    </main>`;
}

PolyflowApp.mount(App);
```

**The theme and the edges.** The library themes by a class: the element that
carries `theme-light` or `theme-dark`, and everything under it, gets that
theme's colours as CSS variables (`.theme-dark, .theme-dark *`). The runtime
puts the class on `<html>` from the `data-theme` the bridge wrote (§8.4), as
its script loads — in the `<head>`, so before anything is painted — and again
on `polyflowlook`. Opened somewhere with no bridge, it goes by
`prefers-color-scheme`. Its stylesheet gives `body` the theme's background
and text colour and pads it by `--polyflow-safe-*`, falling back to
`env(safe-area-inset-*)`. The library also has a grey theme, which nothing on
the phone asks for, and three density classes (`density-compact` and two
more) that set variables none of its published rules read, so the runtime
sets no density: there is nothing for one to change. What it does have for a
narrow screen is its own rules under `max-width: 768px`, which a phone meets
without being asked.

**How the phone carries it.** As two Metro assets with an extension of their
own, `.appui` (`metro.config.js`), not as JavaScript: a megabyte of someone
else's code inside the app's bundle would make it a fifth larger, in every
install and every update of the bundle, and is of no use to it. As assets
the files are in a store build, in an over-the-air update and on a development
server alike, and nothing reads them until an app is opened
(`platform/app-ui.ts`). The two have different base names because Android
keeps an asset under its name without the extension.

On first use the phone fetches each file through `expo-asset`, checks its
size and sha256 against the ones this build was made with
(`apps/ui-runtime.ts`), and keeps it under its hash in the cache directory;
after that the name is the proof, as for an app's own blobs. Each time an app
is laid out the two files are copied into its run folder, last. If they cannot
be had, an app that does not link them runs anyway and one that does is not
run, with a sentence saying why.

**Whose names they are.** `polyflow-ui.js` and `polyflow-ui.css` at the top of
an app are reserved, in any case, as a file or as a folder. The host refuses
them when the agent builds (`apps.py`), with a refusal that points at
`app_ui_reference`. The phone does not trust that: a file of the app's under
either name is not fetched and not written, and the runtime is written after
everything else (`apps/ui.ts`, `platform/app-cache.ts`). A page in a folder
links `../polyflow-ui.js`; a file of that name deeper in the app shadows
nothing and is the app's own.

**No wall moved.** The policy (§8.3) is unchanged. The runtime is a script in
the app's own folder, which the policy already allowed, and it runs with
exactly an app's rights: it is not trusted by the phone and holds nothing an
app does not. What the library needed that the policy forbids was solved in
the build, which fails rather than ship it:

- The stylesheet `@import`s a font from Google. The import is cut and the
  phone's interface font is named instead; no font file is carried.
- The stylesheet repeats its themes once for each component under class names
  that only one of them uses. The copies nothing can match are cut, which
  halves the file; the build checks each name against the library's code
  before it cuts.
- No `eval`, `new Function`, worker, dynamic `import()`, `fetch`,
  `XMLHttpRequest`, `WebSocket` or beacon appears in the script.
- The components add `<style>` elements and inline styles to the page (Font
  Awesome's stylesheet, for one), which `'unsafe-inline'` for styles already
  allowed.

**What the agent is told.** `app_create`'s description carries the setup, one
complete app, the component names and the half-dozen rules a model gets wrong
(`onPress`, `isDisabled`, `variant`). The rest is `app_ui_reference`: with no
argument an overview, with a component's name its props and an example. Both
come from `host/polyflow_agents_push/ui_reference.py`, which the build writes
from the package's published type declarations and
`scripts/app-ui/reference.mjs`. Only what version 0.1.0 on npm exports is
documented, and where its code does less than its declarations say, the
reference says what it does: an `Alert`'s `variant` has no effect, a `Switch`
takes its text as children and ignores `label` and `onToggle`, `AutoComplete`
draws nothing, a `ToggleButton` does not report its state. A toast's
`description` is set as HTML by the library; the reference says to keep
outside text out of it. A test holds these notes to the built runtime, so a
version that puts one right fails until the note goes. Of what 0.1.0 added,
two are left out, each with its reason in the reference: `SpotlightSearch` (a
command palette worked from a keyboard) and `CollapsibleSearch` (the search
inside `PageHeader`).

**Where it is tested.** `__tests__/unit/app-ui-runtime.test.ts` rebuilds and
compares the committed files, checks their hashes and versions, and runs the
script in a jsdom page with the real bridge: the example from the tool's
description, the demo app, and every example in the reference. jsdom has no
policy and no layout. `scripts/app-ui-smoke.mts` does the same in headless
Chrome from a `file://` folder laid out as the phone lays one out, under the
real policy, and fails on any policy violation, console error or request
outside the folder; it is run by hand, since CI has no browser.

**What is not known.** Neither test is a phone. Not established: that the two
web views load a megabyte script from `file://` quickly enough to be pleasant;
that `expo-asset` delivers an `.appui` asset in Expo Go, in a store build and
after an update on both platforms (the export contains them; nothing has
fetched one on a device); how the components feel under a finger — they were
drawn for a desktop, and their touch targets are small; and how any of it
looks on a phone's screen and fonts.
