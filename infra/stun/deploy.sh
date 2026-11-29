#!/bin/bash
# Break-glass install of stun-responder; the normal path is the stun-deploy workflow (workflow_dispatch).
# Builds apps/stun on this machine for the server's CPU (static musl binary)
# and installs it on the shared server as the systemd service
# stun-responder, running as the system user `stun`, on UDP 3478, through the
# same /usr/local/sbin/stun-activate-incoming the workflow runs (flock).
#
#   SSH_TARGET=<user>@<SERVER_65_IP> SSH_OPTS="-i <key> -p <SSH_PORT> -o IdentitiesOnly=yes" bash infra/stun/deploy.sh
# or with any command that runs a remote command given as its last argument
# and forwards stdin, for example the lab helper:
#   REMOTE_SHELL="<path>/lab-ssh.sh 65" bash infra/stun/deploy.sh
#
# Optional: STUN_BIN=<prebuilt linux binary> skips the build.
# Needs cargo with the <arch>-unknown-linux-musl target and, on a non-Linux
# machine, cargo-zigbuild (zig as the linker). Never builds on the server.
#
# This is also the admin path for what a release cannot change: before the
# install it runs infra/stun/install-on-server.sh on the server (user `stun`,
# the systemd unit, the activation command /usr/local/sbin/stun-activate-incoming).
# `--setup-only` runs just that step, without a build or an install:
#   SSH_TARGET=... SSH_OPTS=... bash infra/stun/deploy.sh --setup-only
# The script never changes firewall rules, nginx or DNS: it only reports the
# state of UDP 3478. Rollback is in infra/stun/README.md.
set -euo pipefail
cd "$(dirname "$0")/../.."

setup_only=0
case "${1:-}" in
  "") ;;
  --setup-only) setup_only=1 ;;
  *) echo "usage: deploy.sh [--setup-only]" >&2; exit 2 ;;
esac

# The release must be exactly a commit that is already on origin/main.
if [ -n "$(git status --porcelain)" ]; then
  echo "working tree is not clean: commit or stash first (git status)" >&2
  exit 1
fi
git fetch --quiet origin main
if ! git merge-base --is-ancestor HEAD origin/main; then
  echo "HEAD $(git rev-parse --short HEAD) is not on origin/main: push it first" >&2
  exit 1
fi

if [ -n "${REMOTE_SHELL:-}" ]; then
  # Word splitting is intended: REMOTE_SHELL is a command plus its arguments.
  # shellcheck disable=SC2206
  remote=($REMOTE_SHELL)
else
  : "${SSH_TARGET:?set SSH_TARGET (with SSH_OPTS) or REMOTE_SHELL}"
  # shellcheck disable=SC2206
  remote=(ssh ${SSH_OPTS:-} "$SSH_TARGET")
fi

# Admin setup from this commit's infra/stun, in a throwaway directory on the server (not in the deploy user's
# incoming directory). The remote command is expanded on the server, hence the quoting.
echo "== admin setup (user stun, systemd unit, activation command)"
COPYFILE_DISABLE=1 tar --no-xattrs -C infra/stun -czf - stun-responder.service activate-incoming.sh install-on-server.sh |
  "${remote[@]}" "set -e; s=\$(mktemp -d); trap 'rm -rf \"\$s\"' EXIT; tar -xzf - --no-same-owner -C \"\$s\"; bash \"\$s/install-on-server.sh\" \"\$s\""
if [ "$setup_only" = 1 ]; then
  echo "== done (setup only)"
  exit 0
fi

# TMPDIR picks where the throwaway build lands (it is deleted on exit).
work="$(mktemp -d "${TMPDIR:-/tmp}/stun-deploy.XXXXXX")"
trap 'rm -rf "$work"' EXIT
bundle="$work/bundle"
mkdir -p "$bundle"

arch="$("${remote[@]}" 'uname -m' </dev/null)"
case "$arch" in
  x86_64 | aarch64) target="$arch-unknown-linux-musl" ;;
  *) echo "deploy: unsupported server architecture: $arch" >&2; exit 1 ;;
esac
echo "== server architecture $arch, target $target"

if [ -n "${STUN_BIN:-}" ]; then
  cp "$STUN_BIN" "$bundle/stun-responder"
else
  # A throwaway target dir keeps the build out of the repo and off the disk
  # once the script ends.
  export CARGO_TARGET_DIR="$work/target"
  build=(cargo build)
  if [ "$(uname -s)" != Linux ]; then build=(cargo zigbuild); fi
  echo "== build ${build[*]} --release --target $target"
  (cd apps/stun && "${build[@]}" --release --locked --target "$target")
  cp "$CARGO_TARGET_DIR/$target/release/stun-responder" "$bundle/stun-responder"
fi
chmod 755 "$bundle/stun-responder"
cp infra/stun/stun-responder.service "$bundle/"
ls -l "$bundle/stun-responder"

echo "== upload and install (the same step as the stun-deploy workflow; it waits for any other install)"
id="$(date -u +%Y%m%d-%H%M%S)-$(git rev-parse --short=12 HEAD)"
# One SSH session: the bundle travels on stdin and is unpacked by `chat-deploy` (as CI uploads it) into
# /opt/chat/incoming/stun-<id>, a directory that user creates (mkdir fails on one that already exists): root never
# writes into that user's directory, where a link placed in advance could redirect it. Then the activation installed
# by the setup step above runs through that user's sudo rule, as in the workflow. The command is expanded on the
# server except for the id, hence the quoting.
COPYFILE_DISABLE=1 tar --no-xattrs -C "$bundle" -czf - . | "${remote[@]}" \
  "set -e; cd /; d=/opt/chat/incoming/stun-$id; sudo -n -u chat-deploy -- sh -c \"umask 022 && mkdir \$d && tar -xzf - -C \$d\"; sudo -n -u chat-deploy -- sudo -n /usr/local/sbin/stun-activate-incoming $id </dev/null"
echo "== done"
