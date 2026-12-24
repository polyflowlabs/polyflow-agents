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

COPY polyflow_agents_push /opt/polyflow/plugins/polyflow_agents_push
COPY bundle/agent/start.py /opt/polyflow/start.py

ENV HERMES_HOME=/opt/data
ENTRYPOINT ["/opt/hermes/.venv/bin/python", "/opt/polyflow/start.py"]
