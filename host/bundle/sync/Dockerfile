# Built with host/ as its context, so it can take the sync tool as it is.
FROM python:3.12-alpine
RUN adduser -D -u 10001 ksync && mkdir -p /state && chown ksync:ksync /state && chmod 700 /state
COPY knowledge_sync/sync.py /app/sync.py
COPY bundle/sync/run.sh /app/run.sh
USER ksync
ENV KNOWLEDGE_SYNC_HOME=/state OPENVIKING_ENDPOINT=http://store:1933 PYTHONUNBUFFERED=1
VOLUME ["/state"]
ENTRYPOINT ["/bin/sh", "/app/run.sh"]
