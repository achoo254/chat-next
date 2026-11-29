#!/bin/bash
# Creates the restricted `chat-deploy` user used by GitHub Actions to deploy
# chat (run as root on the server; the public key comes on stdin):
#   bash /opt/chat/infra/setup-deploy-user.sh < chat-deploy.pub
# With empty stdin (`< /dev/null`) it keeps the installed key and only
# reinstalls the sudo command, e.g. after activate-incoming.sh changed.
# The user can only write /opt/chat/incoming and run two root-owned commands
# through sudo: /usr/local/sbin/chat-activate-incoming <release-id> and
# /usr/local/sbin/stun-activate-incoming <release-id> (the stun-deploy workflow;
# installed by infra/stun/install-on-server.sh, see infra/stun/README.md).
# This is admin setup: run it from the root-owned /opt/chat/infra, which only a
# root deploy (infra/chat/deploy.sh) writes, never from a release upload.
set -euo pipefail
USER_NAME=chat-deploy
ROOT=/opt/chat
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

pub="$(cat)"
id "$USER_NAME" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$USER_NAME"
home="$(getent passwd "$USER_NAME" | cut -d: -f6)"
if [ -n "$pub" ]; then
	[[ "$pub" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+(\ .*)?$ ]] || { echo "expected one ssh-ed25519 public key on stdin" >&2; exit 2; }
	install -d -m 700 -o "$USER_NAME" -g "$USER_NAME" "$home/.ssh"
	# `restrict`: no port/agent/X11 forwarding and no pty.
	printf 'restrict %s\n' "$pub" >"$home/.ssh/authorized_keys"
	chown "$USER_NAME:$USER_NAME" "$home/.ssh/authorized_keys"
	chmod 600 "$home/.ssh/authorized_keys"
elif [ ! -s "$home/.ssh/authorized_keys" ]; then
	echo "no key installed yet; pass the public key on stdin" >&2
	exit 2
fi

install -d -m 750 -o "$USER_NAME" -g "$USER_NAME" "$ROOT/incoming"
install -m 755 -o root -g root "$ROOT/infra/activate-incoming.sh" /usr/local/sbin/chat-activate-incoming
# sudo's default secure_path lacks /usr/local/bin, where pm2 lives on this
# server; widen it for this user only, not for the whole machine.
# Checked with visudo before it goes in: a broken file in sudoers.d breaks sudo for everyone.
rules="$(mktemp)"
trap 'rm -f "$rules"' EXIT
{
	printf 'Defaults:%s secure_path="/usr/local/sbin:/usr/local/bin:/sbin:/bin:/usr/sbin:/usr/bin"\n' "$USER_NAME"
	printf '%s ALL=(root) NOPASSWD: /usr/local/sbin/chat-activate-incoming\n' "$USER_NAME"
	printf '%s ALL=(root) NOPASSWD: /usr/local/sbin/stun-activate-incoming\n' "$USER_NAME"
} >"$rules"
visudo -cf "$rules" >/dev/null
install -m 440 -o root -g root "$rules" /etc/sudoers.d/chat-deploy
echo "setup-deploy-user: done"
