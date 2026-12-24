# Built with host/ as its context, so it can take the phone and watch plugin
# as it is.
#
# Hermes as published, plus the two plugins the private agent needs. Both go in
# at build time because the running agent has no route to the internet.
ARG HERMES_IMAGE=nousresearch/hermes-agent:stable
FROM ${HERMES_IMAGE}

# The OpenViking memory provider, at the revision this Hermes release reviewed,
# and the small Node bridge it captures and recalls through.
RUN set -eu; export PATH="/command:$PATH" HERMES_HOME=/opt/polyflow/seed HOME=/opt/polyflow/seed; \
    mkdir -p /opt/polyflow/seed; chown hermes:hermes /opt/polyflow/seed; cd /opt/polyflow/seed; \
    s6-setuidgid hermes hermes plugins install openviking --yes-deps --no-enable; \
    cd plugins/openviking; s6-setuidgid hermes npm install --omit=dev --no-audit --no-fund; \
    test -f node_modules/@openviking/hermes-plugin/run.mjs; \
    mv /opt/polyflow/seed/plugins /opt/polyflow/plugins; rm -rf /opt/polyflow/seed /opt/polyflow/plugins/*.lock

# The phone app and the watch bridge, as already installed on people's
# devices, start a chat with an empty working folder. This Hermes refuses that
# where earlier ones took it to mean "yours". Read empty as not given; the
# build stops if the line this changes is no longer there.
RUN python3 - <<'PY'
from pathlib import Path
path = Path("/opt/hermes/gateway/session_policy.py")
text = path.read_text()
old = "    cwd_named = 'cwd' in params\n"
assert text.count(old) == 1, "session_policy.py has changed: look at the empty-cwd patch again"
path.write_text(text.replace(old, "    cwd_named = bool(params.get('cwd'))\n"))
PY

# The voice answers are read aloud in, so speech is made here and not by an
# online service.
# LJ Speech is in the public domain; Piper's default voice (lessac) is licensed
# for research only and must not ship in an image.
RUN set -eu; mkdir -p /opt/polyflow/voices; \
    /opt/hermes/.venv/bin/python -m piper.download_voices en_US-ljspeech-medium --download-dir /opt/polyflow/voices; \
    test -f /opt/polyflow/voices/en_US-ljspeech-medium.onnx; chmod -R a+rX /opt/polyflow/voices

COPY polyflow_agents_push /opt/polyflow/plugins/polyflow_agents_push
COPY bundle/agent/start.py /opt/polyflow/start.py
COPY bundle/agent/pair.py /usr/local/bin/polyflow-pair
COPY bundle/agent/phone.py /usr/local/bin/polyflow-phone
RUN chmod 755 /usr/local/bin/polyflow-pair /usr/local/bin/polyflow-phone

# The watch's way in, kept running beside Hermes by the image's own supervisor.
COPY bundle/agent/watch_door.py /opt/polyflow/watch_door.py
RUN set -eu; d=/etc/s6-overlay/s6-rc.d; mkdir -p $d/polyflow-watch; echo longrun > $d/polyflow-watch/type; \
    printf '#!/bin/sh\nexport HERMES_HOME=/opt/data\nexec /command/s6-setuidgid hermes /opt/hermes/.venv/bin/python /opt/polyflow/watch_door.py\n' > $d/polyflow-watch/run; \
    chmod 755 $d/polyflow-watch/run; touch $d/user/contents.d/polyflow-watch

ENV HERMES_HOME=/opt/data
ENTRYPOINT ["/opt/hermes/.venv/bin/python", "/opt/polyflow/start.py"]
