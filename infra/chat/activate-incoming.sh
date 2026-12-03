#!/bin/bash
# Root-owned entry point for CI deploys, installed by setup-deploy-user.sh as
# /usr/local/sbin/chat-activate-incoming and allowed to the `chat-deploy`
# user through sudo (nothing else is). CI uploads a release to
# /opt/chat/incoming/<id>; this script copies it (read as `chat-deploy`) into
# a fresh root-only directory (at most MAX_UPLOAD_BYTES, within COPY_TIMEOUT),
# removes the upload, checks the copy, moves the copy to
# /opt/chat/releases/<id>, replaces its nginx
# conf with the reviewed copy from the root-owned /opt/chat/infra/nginx (so an
# upload cannot change nginx), and runs /opt/chat/infra/activate-release.sh.
# The Zalo sidecar bundle and firewall host list in the release are checked first; just
# before activation the bundle (code run as the sandbox user `zalo`) is installed, so the
# API that activation restarts starts the new sidecar, and the host list is only compared
# with the installed one, with a warning when they differ. A failed activation puts the
# previous bundle back (infra/chat/zalo-sandbox/install-from-release.sh).
# The release never changes the host: infra scripts, the nginx conf, the firewall host
# list and this script itself change only through a root deploy (infra/chat/deploy.sh,
# then setup-deploy-user.sh for this command).
set -euo pipefail
umask 022
# The deploy user's tar runs from here; root's own working directory may be closed to it.
cd /
ROOT=/opt/chat
DEPLOY_USER=chat-deploy
# A release (static web and one binary) is far below this; the cap stops an upload of sparse or growing
# files from filling the disk through root's copy.
MAX_UPLOAD_BYTES=$((2 * 1024 * 1024 * 1024))
COPY_TIMEOUT=600
ID="${1:?usage: chat-activate-incoming <release-id>}"
[[ "$ID" =~ ^[0-9]{8}-[0-9]{6}-[0-9a-f]{12}$ ]] || { echo "bad release id" >&2; exit 2; }

# One activation at a time: a CI deploy and a manual release from a dev machine may meet.
exec 9>/run/chat-activate.lock
flock -w 600 9 || { echo "another activation still holds /run/chat-activate.lock" >&2; exit 1; }
# The release path and every check below assume nobody but root can rename or replace an entry of
# /opt/chat or /opt/chat/releases.
install -d -m 755 -o root -g root "$ROOT/releases"
chown root:root "$ROOT" "$ROOT/releases"
chmod go-w "$ROOT" "$ROOT/releases"
# shellcheck source=infra/chat/root-only-tree.sh
. "$ROOT/infra/root-only-tree.sh"
SRC="$ROOT/incoming/$ID"
STAGE="$ROOT/staging"
DST="$ROOT/releases/$ID"
[ ! -e "$DST" ] || { echo "release $ID already exists" >&2; exit 2; }
[ -d "$SRC" ] && [ ! -L "$SRC" ] || { echo "incoming release $ID missing" >&2; exit 2; }

# The upload is copied, never moved: a process of the deploy user could keep a
# working directory or an open directory inside a moved tree and swap a
# checked file for a symlink while root works on it (nginx would then serve
# whatever it points at). Its tar reads the upload with that user's rights;
# root only extracts into a directory of its own that nobody else can enter.
# GNU tar creates a symbolic link whose target leaves the tree only after the
# last member, so no member is written through one. A hard link can still
# name a file outside the copy, so the copy is refused, before any chmod, when
# it holds anything but directories and regular files with a single link.
# Every check runs on that copy.
install -d -m 700 -o root -g root "$STAGE"
NEW="$(mktemp -d "$STAGE/$ID.XXXXXXXX")"
trap 'rm -rf "$NEW"' EXIT
reject() {
	echo "incoming release $ID $1" >&2
	exit 2
}
# The stream passes through at most MAX_UPLOAD_BYTES; one byte more fails the pipeline (pipefail).
cap_stream() {
	head -c "$MAX_UPLOAD_BYTES"
	[ "$(head -c 1 | wc -c)" -eq 0 ]
}
if ! timeout "$COPY_TIMEOUT" runuser -u "$DEPLOY_USER" -- tar -C "$SRC" -cf - . 9>&- | cap_stream |
	timeout "$COPY_TIMEOUT" tar -C "$NEW" -xf - --no-same-owner --no-same-permissions --no-overwrite-dir; then
	rm -rf -- "$SRC"
	reject "could not be copied (larger than $MAX_UPLOAD_BYTES bytes, slower than ${COPY_TIMEOUT}s, or unreadable)"
fi
rm -rf -- "$SRC"
links="$(find "$NEW" \( \( ! -type f ! -type d \) -o \( -type f -links +1 \) \) -print -quit)" ||
	reject "could not be listed"
[ -z "$links" ] || reject "contains links, hard links or special files"
[ -f "$NEW/server" ] && [ -f "$NEW/web/index.html" ] || reject "incomplete"

rm -rf "${NEW:?}/nginx"
cp -R "$ROOT/infra/nginx" "$NEW/nginx"
# `=` leaves the set-group-ID bit of a directory alone, hence the explicit ug-s.
chmod -R u=rwX,go=rX,ug-s "$NEW"
chmod 755 "$NEW/server"

# The Zalo sidecar bundle and the firewall host list travel with the release. They are checked here,
# before anything is activated: a release whose host list reaches outside zalo.me, or whose bundle
# does not match its digest, is refused. Only the bundle is installed, right before activation.
ZALO_INSTALL="$ROOT/infra/zalo-sandbox/install-from-release.sh"
if [ -f "$ZALO_INSTALL" ]; then
	bash "$ZALO_INSTALL" validate "$NEW" 9>&- || reject "refused: its Zalo files did not pass the check"
fi
# Everything root's, writable by root only and without set-ID bits, or nothing goes live.
root_only_tree "$NEW" || reject "is not root-owned and closed to others after the copy"
mv "$NEW" "$DST"
trap - EXIT

# The bundle goes in before the API restarts: the API starts the sidecar from this file, and a bundle
# installed after it would only run from the next restart (a deploy used to run the previous one).
zalo_updated=0
if [ -f "$ZALO_INSTALL" ]; then
	zalo_out="$(bash "$ZALO_INSTALL" install "$DST" 9>&-)"
	echo "$zalo_out"
	[[ "$zalo_out" != *"bundle: updated"* ]] || zalo_updated=1
fi
# pm2 may start its daemon here; it must not inherit the lock (fd 9) or the lock would outlive this run.
if ! bash "$ROOT/infra/activate-release.sh" "$ID" 9>&-; then
	# The previous release is back (activate-release.sh rolled back); so is its bundle.
	[ "$zalo_updated" = 0 ] || bash "$ZALO_INSTALL" restore 9>&- || echo "the previous Zalo sidecar bundle could not be restored" >&2
	exit 1
fi
