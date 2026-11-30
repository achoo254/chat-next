#!/bin/bash
# Installs a stun-responder bundle uploaded to /opt/chat/incoming/stun-<release-id> (by the stun-deploy workflow as
# `chat-deploy`, or by infra/stun/deploy.sh). Installed as root at /usr/local/sbin/stun-activate-incoming by
# infra/stun/install-on-server.sh; `chat-deploy` may run it through sudo (infra/chat/setup-deploy-user.sh).
#   stun-activate-incoming <release-id>
# One install at a time (flock). The upload is copied (read as `chat-deploy`) into a fresh root-only directory under
# /opt (at most MAX_UPLOAD_BYTES, within COPY_TIMEOUT) and the upload removed; the copy is rejected if it holds links,
# hard links or special files or misses the binary. The new binary must run here first (`--version` in a throwaway
# sandboxed unit with a dynamic user and a time limit, never as root), then replaces /usr/local/bin/stun-responder (the
# replaced binary kept as stun-responder.prev) and the service restarts and must come up and hold UDP 3478; otherwise
# the previous binary is put back and the service restarted on it.
# Firewall, nginx and DNS are only reported, never changed.
# The release never changes the host: nothing from the upload runs as root, and the user `stun`, the systemd unit and
# this script itself are installed only by infra/stun/install-on-server.sh from an admin login. A bundle whose unit
# differs from the installed one gets a warning, and its binary is installed anyway.
set -euo pipefail
umask 022
# The deploy user's tar runs from here; root's own working directory may be closed to it.
cd /
DEPLOY_USER=chat-deploy
# The bundle is one static binary and a unit file; the cap stops an upload of sparse or growing files from filling
# the disk through root's copy.
MAX_UPLOAD_BYTES=$((256 * 1024 * 1024))
COPY_TIMEOUT=300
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

# The upload path assumes nobody but root can rename or replace an entry of /opt/chat.
chown root:root /opt/chat
chmod go-w /opt/chat
SRC="/opt/chat/incoming/stun-$ID"
[ -d "$SRC" ] && [ ! -L "$SRC" ] || { echo "incoming stun bundle $ID missing" >&2; exit 2; }
# The upload is copied, never moved: a process of the deploy user could keep a working directory or an open directory
# inside a moved tree and swap a file for a symlink while root works on it. Its tar reads the upload with that user's
# rights; root only extracts into a directory of its own under /opt (not /tmp) that nobody else can enter, and works
# on that copy only. GNU tar creates a symbolic link whose target leaves the tree only after the last member, so no
# member is written through one; a hard link can still name a file outside the copy, so the copy is refused, before
# any chmod, when it holds anything but directories and regular files with a single link.
work="$(mktemp -d /opt/.stun-activate.XXXXXXXX)"
trap 'rm -rf "$work"; rm -f "$BIN.new" "$BIN.prev.new"' EXIT
mkdir "$work/bundle"
# The stream passes through at most MAX_UPLOAD_BYTES; one byte more fails the pipeline (pipefail).
cap_stream() {
	head -c "$MAX_UPLOAD_BYTES"
	[ "$(head -c 1 | wc -c)" -eq 0 ]
}
if ! timeout "$COPY_TIMEOUT" runuser -u "$DEPLOY_USER" -- tar -C "$SRC" -cf - . 9>&- | cap_stream |
	timeout "$COPY_TIMEOUT" tar -C "$work/bundle" -xf - --no-same-owner --no-same-permissions --no-overwrite-dir; then
	rm -rf -- "$SRC"
	echo "stun bundle $ID could not be copied (larger than $MAX_UPLOAD_BYTES bytes, slower than ${COPY_TIMEOUT}s, or unreadable)" >&2
	exit 2
fi
rm -rf -- "$SRC"
links="$(find "$work/bundle" \( \( ! -type f ! -type d \) -o \( -type f -links +1 \) \) -print -quit)" ||
	{ echo "stun bundle $ID could not be listed" >&2; exit 2; }
[ -z "$links" ] || { echo "stun bundle $ID has links, hard links or special files" >&2; exit 2; }
[ -s "$work/bundle/stun-responder" ] || { echo "stun bundle $ID has no stun-responder" >&2; exit 2; }
# `=` leaves the set-group-ID bit of a directory alone, hence the explicit ug-s.
chmod -R u=rwX,go=rX,ug-s "$work/bundle"
chmod 755 "$work/bundle/stun-responder"
# Everything root's, writable by root only and without set-ID bits, or nothing is installed.
unsafe="$(find "$work" \( ! -user root -o ! -group root -o -perm /022 -o -perm /6000 \) -print -quit)" ||
	{ echo "stun bundle $ID could not be listed" >&2; exit 2; }
[ -z "$unsafe" ] || { echo "stun bundle $ID is not root-owned and closed to others after the copy" >&2; exit 2; }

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

# The new binary must at least run on this machine before it replaces anything. It runs in a throwaway unit: a
# dynamic user, no network, nothing writable, killed after a few seconds (RuntimeMaxSec) even if the client below is
# stopped by `timeout`.
install -o root -g root -m 755 "$work/bundle/stun-responder" "$BIN.new"
if ! timeout 15 systemd-run --quiet --wait --pipe --collect \
	-p DynamicUser=yes -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
	-p PrivateDevices=yes -p PrivateNetwork=yes -p RuntimeMaxSec=10 -p MemoryMax=32M \
	-- "$BIN.new" --version </dev/null 9>&-; then
	echo "stun-activate-incoming: the new binary did not run (--version); nothing replaced" >&2
	exit 1
fi

# The running binary is kept as $BIN.prev, for the restore below and for a manual rollback.
had_prev=0
if [ -f "$BIN" ]; then
	install -o root -g root -m 755 "$BIN" "$BIN.prev.new"
	mv -f "$BIN.prev.new" "$BIN.prev"
	had_prev=1
fi
mv -f "$BIN.new" "$BIN"
if command -v restorecon >/dev/null 2>&1; then
	restorecon "$BIN"
	[ "$had_prev" = 0 ] || restorecon "$BIN.prev"
fi

# Up means active and holding the UDP port.
service_up() {
	local _
	for _ in 1 2 3 4 5 6 7 8 9 10; do
		if systemctl is-active --quiet stun-responder.service &&
			ss -H -lunp "sport = :$PORT" 2>/dev/null | grep -q '"stun-responder"'; then
			return 0
		fi
		sleep 0.5
	done
	return 1
}

# The service keeps running as its own user; nothing it starts needs the lock.
systemctl restart stun-responder.service 9>&- || true
if ! service_up; then
	echo "stun-activate-incoming: service did not come up on the new binary" >&2
	journalctl -u stun-responder.service -n 20 --no-pager >&2 || true
	if [ "$had_prev" = 1 ]; then
		echo "stun-activate-incoming: restoring the previous binary" >&2
		install -o root -g root -m 755 "$BIN.prev" "$BIN.new"
		mv -f "$BIN.new" "$BIN"
		if command -v restorecon >/dev/null 2>&1; then
			restorecon "$BIN"
		fi
		systemctl restart stun-responder.service 9>&- || true
		if service_up; then
			echo "stun-activate-incoming: the previous binary runs again" >&2
		else
			echo "stun-activate-incoming: the previous binary did not come up either" >&2
		fi
	fi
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
