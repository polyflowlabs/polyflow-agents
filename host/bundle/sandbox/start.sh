#!/bin/sh
# The host key and the work folder live in the volume, so a rebuilt container
# is still the machine the agent knows.
set -eu
mkdir -p /sandbox/ssh /sandbox/home
chmod 700 /sandbox/ssh
[ -f /sandbox/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N "" -f /sandbox/ssh/ssh_host_ed25519_key
chown work:work /sandbox/home
chmod 750 /sandbox/home
# A locked account cannot log in even with a key; give it an unusable password instead.
usermod -p '*' work
exec /usr/sbin/sshd -D -e
