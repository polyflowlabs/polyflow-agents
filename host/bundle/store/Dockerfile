FROM python:3.12-slim
# OpenViking is AGPL-3.0. It is installed unmodified from PyPI and run as a
# service of its own; see README.md, "Licences".
RUN pip install --no-cache-dir openviking==0.5.10 \
 && useradd --uid 10001 --create-home ov \
 && mkdir -p /data /keys && chown ov:ov /data /keys
COPY start.py /start.py
USER ov
ENV HOME=/data
VOLUME ["/data", "/keys"]
EXPOSE 1933
ENTRYPOINT ["python", "-u", "/start.py"]
