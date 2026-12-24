# Where the cloud agent's shell and file tools run. Hermes reaches it over SSH
# and it holds nothing: no store key, no login, no provider key. It is on the
# network that reaches the internet and not on the private one.
FROM debian:13-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server ca-certificates curl git python3 python3-venv python3-pip jq unzip less procps \
 && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
 && useradd --uid 10002 --home-dir /sandbox/home --no-create-home --shell /bin/bash work \
 && mkdir -p /run/sshd
COPY sshd_config /etc/ssh/sshd_config
COPY start.sh /start.sh
VOLUME ["/sandbox"]
EXPOSE 22
ENTRYPOINT ["/bin/sh", "/start.sh"]
