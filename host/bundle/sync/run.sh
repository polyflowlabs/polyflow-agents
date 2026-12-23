#!/bin/sh
# With no arguments: sync on a timer, for as long as the container runs.
# With arguments: one `sync.py` command (auth, run, status).
set -eu
OPENVIKING_API_KEY="$(cat /keys/user.key)"
export OPENVIKING_API_KEY

if [ "$#" -gt 0 ]; then
    exec python /app/sync.py "$@"
fi

while :; do
    if [ -f /state/token.json ]; then
        python /app/sync.py run || echo "sync: that run failed; trying again in ${SYNC_EVERY}s"
    else
        echo "sync: not connected to Google yet (polyflow-host connect-google)"
    fi
    sleep "${SYNC_EVERY:-900}"
done
