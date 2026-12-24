#!/bin/sh
# With no arguments: sync on a timer, for as long as the container runs.
# With arguments: one `sync.py` command (connect-mail, run, status, ...).
set -eu
OPENVIKING_API_KEY="$(cat /keys/user.key)"
export OPENVIKING_API_KEY

if [ "$#" -gt 0 ]; then
    exec python /app/sync.py "$@"
fi

# A run writes a limited number of documents and saves its place, so a long
# first pass loses little if it is interrupted. While a run leaves work behind,
# the next one starts at once; the timer is for when everything is read.
while :; do
    pause="${SYNC_EVERY:-900}"
    if [ -f /state/account.json ]; then
        if python /app/sync.py run --max "${SYNC_MAX:-100}" 2>&1 | tee /tmp/run.log; then
            if grep -Eq ' [1-9][0-9]* (messages )?left for the next run' /tmp/run.log; then
                pause=5
            fi
        fi
        grep -q . /tmp/run.log || echo "sync: that run said nothing; trying again in ${pause}s"
    else
        echo "sync: no mailbox or calendar connected yet (polyflow-host connect-mail)"
    fi
    sleep "$pause"
done
