#!/usr/bin/env bash
# What a charm-triage sweep looks at (docs/charm.md §5.2, "Scheduled sweeps").
#
# The cron job runs this first and puts its output in the agent's prompt, so
# the model judges a page of facts and does not spend a turn hunting for them.
# Each source prints "not signed in" when it has no credentials on this host,
# and the sweep carries on with the rest.
#
# Install it in the *firing profile's* scripts dir ($HERMES_HOME/scripts/charm-sweep.sh);
# the job names it by --script and the scheduler resolves it against HERMES_HOME.
# The fallbacks below also let it find machine-level deps when run from a profile.
export PATH="$PATH:$HOME/.local/bin"
HERMES_ROOT="${HERMES_HOME:-$HOME/.hermes}"
PY="$HERMES_ROOT/hermes-agent/venv/bin/python"
[ -x "$PY" ] || PY="$HOME/.hermes/hermes-agent/venv/bin/python"
[ -x "$PY" ] || PY=python3
RECENT_S=2700 # a sweep is every 30 min; overlap a little so nothing slips between two

echo "Now: $(date '+%A %Y-%m-%d %H:%M %Z (UTC%z)')"

echo
echo "## Things the user asked you to watch"
WATCHES="${POLYFLOW_CHARM_HOME:-$HOME/.hermes/polyflow_agents_push/charm}/watches.json"
"$PY" -c '
import json, sys, time
try:
    watches = [w for w in json.load(open(sys.argv[1])) if float(w.get("until") or 0) > time.time()]
except (OSError, ValueError):
    watches = []
for w in watches:
    print("- id %s: %s (asked %d h ago)" % (w.get("id"), w.get("what"), (time.time() - float(w.get("created") or 0)) / 3600))
if watches:
    print("Check each of these now, with one web search or command each. If it has happened, "
          "return a card that says so, with urgency \"now\" and dedupe_key exactly \"watch:<id>\". "
          "If it has not happened yet, return no card for it.")
else:
    print("(nothing)")
' "$WATCHES"

echo
echo "## Agent work on this host (kanban)"
for status in blocked review running; do
    timeout 20 hermes kanban list --status "$status" --json 2>/dev/null |
        "$PY" -c '
import json, sys
try:
    tasks = json.load(sys.stdin)
except ValueError:
    tasks = []
for t in tasks if isinstance(tasks, list) else []:
    print("- %s: %s %s (assignee %s)" % (sys.argv[1], t.get("id"), t.get("title"), t.get("assignee") or "nobody"))
' "$status"
done
timeout 20 hermes kanban list --status done --json 2>/dev/null |
    "$PY" -c '
import json, sys, time
try:
    tasks = json.load(sys.stdin)
except ValueError:
    tasks = []
recent = float(sys.argv[1])
for t in tasks if isinstance(tasks, list) else []:
    done = float(t.get("completed_at") or 0)
    if time.time() - done < recent:
        print("- finished %d min ago: %s %s" % ((time.time() - done) / 60, t.get("id"), t.get("title")))
' "$RECENT_S"
echo "(end of kanban; no lines above means nothing is blocked, in review, running or just finished)"

echo
echo "## GitHub"
if timeout 15 gh auth status >/dev/null 2>&1; then
    echo "Unread notifications:"
    timeout 20 gh api 'notifications?per_page=15' --jq \
        '.[] | "- \(.reason): \(.subject.type) in \(.repository.full_name): \(.subject.title) (updated \(.updated_at), id \(.id))"' 2>/dev/null
    echo "Pull requests waiting for my review:"
    timeout 20 gh search prs --review-requested=@me --state=open --limit 10 --json repository,title,number,updatedAt --jq \
        '.[] | "- \(.repository.nameWithOwner)#\(.number): \(.title) (updated \(.updatedAt))"' 2>/dev/null
else
    echo "not signed in"
fi

echo
echo "## Google Calendar and Gmail"
GAPI="$HERMES_ROOT/skills/productivity/google-workspace/scripts/google_api.py"
[ -f "$GAPI" ] || GAPI="$HOME/.hermes/skills/productivity/google-workspace/scripts/google_api.py"
GOOGLE_TOKEN="$HERMES_ROOT/google_token.json"
[ -f "$GOOGLE_TOKEN" ] || GOOGLE_TOKEN="$HOME/.hermes/google_token.json"
if [ -f "$GOOGLE_TOKEN" ] && [ -f "$GAPI" ]; then
    echo "Events in the next 12 hours:"
    timeout 30 "$PY" "$GAPI" calendar list \
        --start "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" --end "$(date -u -d '+12 hours' '+%Y-%m-%dT%H:%M:%SZ')" 2>/dev/null | head -c 4000
    echo
    echo "Unread mail marked important, from the last day:"
    timeout 30 "$PY" "$GAPI" gmail search "is:unread is:important newer_than:1d" --max 10 2>/dev/null | head -c 4000
    echo
else
    echo "not signed in"
fi

echo
echo "## Weather here"
timeout 8 curl -fsS 'https://wttr.in/?format=%l:+%C,+%t+(feels+%f),+precipitation+%p,+wind+%w' 2>/dev/null || echo "unavailable"
echo
timeout 8 curl -fsS 'https://wttr.in/?format=j1' 2>/dev/null |
    "$PY" -c '
import json, sys
try:
    today = json.load(sys.stdin)["weather"][0]
    hours = today["hourly"]
    print("Today: high %s°F, low %s°F, %s, chance of rain up to %s%%" % (
        today["maxtempF"], today["mintempF"],
        hours[len(hours) // 2]["weatherDesc"][0]["value"].strip().lower(),
        max(int(h.get("chanceofrain") or 0) for h in hours)))
except Exception:
    pass
'
