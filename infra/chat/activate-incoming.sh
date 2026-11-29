#!/bin/bash
# Root-owned entry point for CI deploys, installed by setup-deploy-user.sh as
# /usr/local/sbin/chat-activate-incoming and allowed to the `chat-deploy`
# user through sudo (nothing else is). CI uploads a release to
# /opt/chat/incoming/<id>; this script copies it (read as `chat-deploy`) into
# a fresh root-only directory, removes the upload, checks the copy, moves the
# copy to /opt/chat/releases/<id>, replaces its nginx
# conf with the reviewed copy from the root-owned /opt/chat/infra/nginx (so an
# upload cannot change nginx), and runs /opt/chat/infra/activate-release.sh.
# The Zalo sidecar bundle and firewall host list in the release are checked first; after
# activation the bundle (code run as the sandbox user `zalo`) is installed and the host
# list is only compared with the installed one, with a warning when they differ
# (infra/chat/zalo-sandbox/install-from-release.sh).
# The release never changes the host: infra scripts, the nginx conf, the firewall host
# list and this script itself change only through a root deploy (infra/chat/deploy.sh,
# then setup-deploy-user.sh for this command).
set -euo pipefail
umask 022
# The deploy user's tar runs from here; root's own working directory may be closed to it.
cd /
ROOT=/opt/chat
DEPLOY_USER=chat-deploy
ID="${1:?usage: chat-activate-incoming <release-id>}"
[[ "$ID" =~ ^[0-9]{8}-[0-9]{6}-[0-9a-f]{12}$ ]] || { echo "bad release id" >&2; exit 2; }

# One activation at a time: a CI deploy and a manual release from a dev machine may meet.
exec 9>/run/chat-activate.lock
flock -w 600 9 || { echo "another activation still holds /run/chat-activate.lock" >&2; exit 1; }
SRC="$ROOT/incoming/$ID"
STAGE="$ROOT/staging"
DST="$ROOT/releases/$ID"
[ ! -e "$DST" ] || { echo "release $ID already exists" >&2; exit 2; }
[ -d "$SRC" ] && [ ! -L "$SRC" ] || { echo "incoming release $ID missing" >&2; exit 2; }

# The upload is copied, never moved: a process of the deploy user could keep a
# working directory or an open directory inside a moved tree and swap a
# checked file for a symlink while root works on it (nginx would then serve
# whatever it points at). Its tar reads the upload with that user's rights;
# root only extracts into a directory of its own that nobody else can enter
# (GNU tar creates a link that points outside only after the last member, so
# no member is written through one). Every check runs on that copy.
install -d -m 700 -o root -g root "$STAGE"
NEW="$(mktemp -d "$STAGE/$ID.XXXXXXXX")"
trap 'rm -rf "$NEW"' EXIT
reject() {
	echo "incoming release $ID $1" >&2
	exit 2
}
if ! runuser -u "$DEPLOY_USER" -- tar -C "$SRC" -cf - . 9>&- |
	tar -C "$NEW" -xf - --no-same-owner --no-same-permissions --no-overwrite-dir; then
	rm -rf -- "$SRC"
	reject "could not be copied"
fi
rm -rf -- "$SRC"
[ -z "$(find "$NEW" ! -type f ! -type d -print -quit)" ] || reject "contains links or special files"
[ -f "$NEW/server" ] && [ -f "$NEW/web/index.html" ] || reject "incomplete"

rm -rf "${NEW:?}/nginx"
cp -R "$ROOT/infra/nginx" "$NEW/nginx"
chmod -R u=rwX,go=rX "$NEW"
chmod 755 "$NEW/server"

# The Zalo sidecar bundle and the firewall host list travel with the release. They are checked here,
# before anything is activated: a release whose host list reaches outside zalo.me, or whose bundle
# does not match its digest, is refused. Only the bundle is installed, after the release is active.
ZALO_INSTALL="$ROOT/infra/zalo-sandbox/install-from-release.sh"
if [ -f "$ZALO_INSTALL" ]; then
	bash "$ZALO_INSTALL" validate "$NEW" 9>&- || reject "refused: its Zalo files did not pass the check"
fi
# Everything root's and writable by root only, or nothing goes live.
[ -z "$(find "$NEW" \( ! -user root -o ! -group root -o -perm /022 \) -print -quit)" ] ||
	reject "is not root-owned and closed to others after the copy"
mv "$NEW" "$DST"
trap - EXIT

# pm2 may start its daemon here; it must not inherit the lock (fd 9) or the lock would outlive this run.
bash "$ROOT/infra/activate-release.sh" "$ID" 9>&-
if [ -f "$ZALO_INSTALL" ]; then
	bash "$ZALO_INSTALL" install "$DST" 9>&-
fi
