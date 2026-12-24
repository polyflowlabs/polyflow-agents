#!/bin/sh
# The host key and the home folder live in volumes, so a rebuilt container is
# still the machine the agent knows, with its work in it.
set -eu
mkdir -p /sandbox/ssh
chmod 700 /sandbox/ssh
[ -f /sandbox/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N "" -f /sandbox/ssh/ssh_host_ed25519_key
chown pn:pn /home/pn
chmod 750 /home/pn
mkdir -p /tmp/hermes-runtime && chown pn:pn /tmp/hermes-runtime && chmod 700 /tmp/hermes-runtime
# A locked account cannot log in even with a key; give it an unusable password instead.
usermod -p '*' pn
exec /usr/sbin/sshd -D -e
