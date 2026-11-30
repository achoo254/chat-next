#!/bin/bash
# Sets up the off-server backup on the server, once (safe to run again). Run as
# root after this folder is in /opt/chat/infra/offsite-backup:
#   setup-server.sh <recipient.asc> <mac-key.pub>
# recipient.asc  the OpenPGP public key the sets are encrypted for; its secret
#                key must never be on this server.
# mac-key.pub    the SSH public key of the Mac; it can run serve.py only.
# It makes no backup: run the printed command for the first set.
set -euo pipefail

HERE=/opt/chat/infra/offsite-backup
ROOT=/srv/offsite-backup
KEYS=/root/.ssh/authorized_keys
MARK=offsite-backup-pull
die() { echo "setup-server: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root"
[ $# -eq 2 ] || die "usage: setup-server.sh <recipient.asc> <mac-key.pub>"
# The cron job and the SSH key run these files as root: nobody else may change them.
for p in /opt/chat /opt/chat/infra /opt/chat/infra/pg-env.sh "$HERE" "$HERE"/*; do
	[ "$(stat -c %U "$p")" = root ] && [ -z "$(find "$p" -maxdepth 0 -perm /022)" ] ||
		die "$p must belong to root, writable by root only"
done
if grep -q 'PRIVATE KEY' "$1"; then die "$1 holds a secret key: give the public key"; fi
home="$(mktemp -d)"
trap 'rm -rf "${home:?}"' EXIT
gpg --homedir "$home" --batch --quiet --with-colons --show-keys "$1" | grep -q '^pub:' ||
	die "$1 is not an OpenPGP public key"
echo test | gpg --homedir "$home" --batch --quiet --trust-model always --recipient-file "$1" --encrypt >/dev/null 2>&1 ||
	die "$1 cannot encrypt"
# The copies of one key can be read with that key only. To change it, follow docs/deployment-guide.md.
if [ -e "$ROOT/recipient.asc" ] && ! cmp -s "$1" "$ROOT/recipient.asc"; then
	die "another encryption key is installed"
fi
read -r kind value _ <"$2" || die "$2 must be one line"
[[ "$kind" == ssh-ed25519 && "$value" =~ ^[A-Za-z0-9+/=]+$ && "$(wc -l <"$2")" -eq 1 ]] ||
	die "$2 must be one ssh-ed25519 public key"
line="restrict,command=\"/usr/bin/python3 -B $HERE/serve.py $HERE/config.json\" $kind $value $MARK"
if ! grep -qxF "$line" "$KEYS"; then
	if grep -qF "$value" "$KEYS"; then die "that SSH key already has another use"; fi
	if grep -q " $MARK\$" "$KEYS"; then die "another $MARK key is installed: remove it first"; fi
	[ -z "$(tail -c1 "$KEYS")" ] || echo >>"$KEYS"
	printf '%s\n' "$line" >>"$KEYS"
fi

install -d -m 700 -o root -g root "$ROOT"
install -m 644 -o root -g root "$1" "$ROOT/recipient.asc"

# After the other backups (02:30 to 03:10); `cd /` because the postgres user cannot read /root.
cat >/etc/cron.d/offsite-backup <<CRON
# Makes the encrypted set of Chat and the Knowledge Base that the Mac pulls.
20 3 * * * root cd / && nice -n 10 ionice -c 3 /usr/bin/python3 -B $HERE/make-set.py $HERE/config.json >> /var/log/offsite-backup.log 2>&1
CRON
chmod 644 /etc/cron.d/offsite-backup
echo "done; first set: cd / && nice -n 10 ionice -c 3 python3 -B $HERE/make-set.py $HERE/config.json"
