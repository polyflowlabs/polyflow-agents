#!/bin/sh
# Installs the Polyflow host on this machine and starts it:
#
#   curl -fsSL https://raw.githubusercontent.com/polyflowlabs/polyflow-agents/main/host/install.sh | sh
#
# It needs Docker, and nothing else: no root, no copy of the repository. It
# puts a handful of files in ~/polyflow-host and runs `polyflow-host up`, which
# downloads the published images and the models. Run it again to update; your
# settings (.env) and everything the host has stored are kept.
#
#   POLYFLOW_HOME=/some/folder   where to put it (default ~/polyflow-host)
#   POLYFLOW_VERSION=1.2         a published version, not the latest
#   POLYFLOW_NO_START=1          put the files in place and stop there
#
# Everything is inside main() so that a download cut short runs nothing.
set -eu

main() {
    home="${POLYFLOW_HOME:-$HOME/polyflow-host}"
    version="${POLYFLOW_VERSION:-}"
    ref="main"
    [ -z "$version" ] || ref="host-v$version"
    source="${POLYFLOW_SOURCE:-https://raw.githubusercontent.com/polyflowlabs/polyflow-agents/$ref/host/bundle}"
    # What the bundle reads from its own folder when it runs. A test holds
    # this list to compose.yml.
    files="polyflow-host compose.yml compose.gpu.yml door/nginx.conf README.md"

    command -v curl >/dev/null 2>&1 || fail "curl is needed to download the files."
    if [ -z "${POLYFLOW_NO_START:-}" ]; then
        command -v docker >/dev/null 2>&1 || fail "Docker is needed. Install it from https://docs.docker.com/engine/install/ and run this again."
        docker compose version >/dev/null 2>&1 || fail "Docker is here but not its compose plugin. Install docker-compose-plugin and run this again."
        docker info >/dev/null 2>&1 || fail "Docker is installed but this user cannot use it. Start Docker, or add yourself to the docker group and sign in again."
    fi

    # Download everything first, so a failure leaves what was there untouched.
    fresh="$(mktemp -d)"
    trap 'rm -rf "$fresh"' EXIT
    for file in $files; do
        mkdir -p "$fresh/$(dirname "$file")"
        curl -fsSL --retry 3 "$source/$file" -o "$fresh/$file" || fail "Could not download $file from $source."
    done
    head -n 1 "$fresh/polyflow-host" | grep -q '^#!' || fail "What was downloaded is not the host's files."

    mkdir -p "$home"
    for file in $files; do
        mkdir -p "$home/$(dirname "$file")"
        cp "$fresh/$file" "$home/$file"
    done
    chmod 755 "$home/polyflow-host"

    # Settings are yours. Only the version asked for is written to them.
    touch "$home/.env"
    if [ -n "$version" ]; then
        grep -v '^POLYFLOW_VERSION=' "$home/.env" > "$fresh/env" || true
        echo "POLYFLOW_VERSION=$version" >> "$fresh/env"
        cp "$fresh/env" "$home/.env"
    fi

    echo "The Polyflow host is in $home."
    if [ -n "${POLYFLOW_NO_START:-}" ]; then
        echo "Start it with: $home/polyflow-host up"
        return
    fi
    echo "Starting it. The first time, this downloads several gigabytes."
    echo
    exec "$home/polyflow-host" up
}

fail() {
    echo "polyflow install: $1" >&2
    exit 1
}

main "$@"
