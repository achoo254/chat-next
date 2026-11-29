#!/bin/bash
# Installs a stun-responder bundle uploaded to /opt/chat/incoming/stun-<release-id> (by the stun-deploy workflow as
# `chat-deploy`, or by infra/stun/deploy.sh). Installed as root at /usr/local/sbin/stun-activate-incoming by
# infra/stun/install-on-server.sh; `chat-deploy` may run it through sudo (infra/chat/setup-deploy-user.sh).
#   stun-activate-incoming <release-id>
# One install at a time (flock). The upload moves to a root-owned temporary directory and is rejected if it holds
# links or special files or misses the binary. The new binary must run here first (`--version`, as the service user
# `stun`, never as root), then replaces /usr/local/bin/stun-responder and the service restarts and must come up.
# Firewall, nginx and DNS are only reported, never changed.
# The release never changes the host: nothing from the upload runs as root, and the user `stun`, the systemd unit and
# this script itself are installed only by infra/stun/install-on-server.sh from an admin login. A bundle whose unit
# differs from the installed one gets a warning, and its binary is installed anyway.
set -euo pipefail
ID="${1:?usage: stun-activate-incoming <release-id>}"
[[ "$ID" =~ ^[0-9]{8}-[0-9]{6}-[0-9a-f]{12}$ ]] || { echo "bad release id" >&2; exit 2; }
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
BIN=/usr/local/bin/stun-responder
UNIT=/etc/systemd/system/stun-responder.service
PORT=3478
SETUP_HINT="run infra/stun/install-on-server.sh from an admin login (infra/stun/deploy.sh --setup-only)"

# One install at a time: a workflow run and a manual install from a dev machine may meet.
exec 9>/run/stun-activate.lock
flock -w 600 9 || { echo "another install still holds /run/stun-activate.lock" >&2; exit 1; }

SRC="/opt/chat/incoming/stun-$ID"
[ -d "$SRC" ] && [ ! -L "$SRC" ] || { echo "incoming stun bundle $ID missing" >&2; exit 2; }
work="$(mktemp -d)"
trap 'rm -rf "$work"; rm -f "$BIN.new"' EXIT
mv "$SRC" "$work/bundle"
chown -R root:root "$work/bundle"
[ -z "$(find "$work/bundle" ! -type f ! -type d -print -quit)" ] || { echo "stun bundle $ID has links or special files" >&2; exit 2; }
[ -s "$work/bundle/stun-responder" ] || { echo "stun bundle $ID has no stun-responder" >&2; exit 2; }

# What only the admin setup installs must already be there.
id stun >/dev/null 2>&1 || { echo "no system user stun: $SETUP_HINT" >&2; exit 1; }
[ -f "$UNIT" ] || { echo "no $UNIT: $SETUP_HINT" >&2; exit 1; }
# Host files come only from the admin setup: here the bundle's unit is compared, never installed.
if [ -f "$work/bundle/stun-responder.service" ] && ! cmp -s "$work/bundle/stun-responder.service" "$UNIT"; then
	echo "warning: the bundle's stun-responder.service differs from the installed unit (not installed)" >&2
	echo "warning: $SETUP_HINT to install it" >&2
fi

# Refuse to take a port that some other program already holds.
holder="$(ss -H -lunp "sport = :$PORT" 2>/dev/null || true)"
if [ -n "$holder" ] && ! grep -q '"stun-responder"' <<<"$holder"; then
	echo "stun-activate-incoming: UDP $PORT is already used by another program:" >&2
	echo "$holder" >&2
	exit 1
fi

echo "== free memory before"
free -m

# The new binary must at least run on this machine before it replaces anything; it runs as the service user.
install -o root -g root -m 755 "$work/bundle/stun-responder" "$BIN.new"
runuser -u stun -- "$BIN.new" --version 9>&-
mv -f "$BIN.new" "$BIN"
if command -v restorecon >/dev/null 2>&1; then
	restorecon "$BIN"
fi

# The service keeps running as its own user; nothing it starts needs the lock.
systemctl restart stun-responder.service 9>&-
for _ in 1 2 3 4 5 6 7 8 9 10; do
	systemctl is-active --quiet stun-responder.service && break
	sleep 0.5
done
if ! systemctl is-active --quiet stun-responder.service; then
	echo "stun-activate-incoming: service did not start" >&2
	journalctl -u stun-responder.service -n 20 --no-pager >&2 || true
	exit 1
fi

echo "== service"
systemctl show stun-responder.service -p ActiveState -p SubState -p MainPID -p User -p MemoryCurrent
echo "== UDP $PORT listeners"
ss -H -lunp "sport = :$PORT"

echo "== firewall (report only, nothing is changed)"
echo "firewalld: $(systemctl is-active firewalld 2>/dev/null || true)"
if command -v iptables >/dev/null 2>&1; then
	echo "iptables INPUT policy: $(iptables -S INPUT 2>/dev/null | awk '$1 == "-P" {print $3}')"
	echo "iptables INPUT rules: $(iptables -S INPUT 2>/dev/null | grep -c '^-A' || true)"
	echo "iptables INPUT rules that mention udp or $PORT:"
	iptables -S INPUT 2>/dev/null | grep -E -- "-p udp|$PORT" || echo "  (none)"
fi

echo "== free memory after"
free -m
echo "stun-responder now runs $ID"
