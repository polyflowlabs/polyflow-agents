# Built with host/ as its context, so it can take the sync tool as it is.
FROM python:3.12-alpine
RUN adduser -D -u 10001 ksync && mkdir -p /state /agenda && chown ksync:ksync /state /agenda && chmod 700 /state && chmod 755 /agenda
COPY knowledge_sync/sync.py /app/sync.py
COPY bundle/sync/run.sh /app/run.sh
USER ksync
ENV KNOWLEDGE_SYNC_HOME=/state KNOWLEDGE_SYNC_AGENDA=/agenda/agenda.json OPENVIKING_ENDPOINT=http://store:1933 PYTHONUNBUFFERED=1
VOLUME ["/state", "/agenda"]
ENTRYPOINT ["/bin/sh", "/app/run.sh"]
