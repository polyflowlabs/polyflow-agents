# Where the cloud agent's hands are: its shell, its files, its browser and its
# desktop. Hermes reaches it over SSH and it holds nothing: no store key, no
# login, no provider key. It is on the network that reaches the internet and
# not on the private one.
#
# Hermes's own sandbox image, which carries the desktop, the browser and the
# driver for computer use, with an SSH server in front.
ARG SANDBOX_IMAGE=nousresearch/hermes-sandbox:desktop
FROM ${SANDBOX_IMAGE}
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server \
 && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
 && mkdir -p /run/sshd
COPY sshd_config /etc/ssh/sshd_config
COPY start.sh /start.sh
VOLUME ["/sandbox", "/home/pn"]
EXPOSE 22
ENTRYPOINT ["/bin/sh", "/start.sh"]
CMD []
