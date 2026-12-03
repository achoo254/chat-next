#!/bin/bash
# Installs the Zalo sidecar's reviewed bundle (zalo-sidecar/) that a release carries and, from an admin
# login only, the firewall's host list. Run as root:
#   install-from-release.sh validate <release-dir>       before the release is activated; exit 2 refuses it
#   install-from-release.sh install  <release-dir>       just before the release is activated (activate-incoming.sh),
#                                                        so the API that starts the sidecar starts this bundle
#   install-from-release.sh restore                      after a failed activation whose install updated the
#                                                        bundle: puts the one kept as .prev back
#   install-from-release.sh install-hosts <hosts.conf>   admin path only (infra/chat/deploy.sh,
#                                                        setup-zalo-sandbox.sh), with the root-owned copy
#                                                        /opt/chat/infra/zalo-sandbox/hosts.conf
# A release without these files changes nothing here.
#
# The upload comes from CI, so it is checked here, by a root-owned script that changes only through a
# root deploy (infra/chat/deploy.sh):
#   - the bundle must be a plain file of a bounded size whose SHA-256 matches its .sha256 file; it is
#     code that runs as the sandbox user `zalo`, so `install` puts it in place like the rest of the release;
#   - every check runs on a private copy of the three files (tar, in a mktemp directory), and `install`
#     installs that same copy, never the release's files by path;
#   - every host in hosts.conf must be a plain lower-case name under zalo.me, or one of the few exact
#     hosts named in EXTRA_HOSTS below. Widening the firewall beyond zalo.me therefore needs a change
#     to this script, which CI cannot make.
# A release never changes the host: `install` only compares the release's hosts.conf with the installed
# list and warns when they differ. The list (and the address refresh after it) changes only through
# `install-hosts`, from an admin login. The firewall mode (learn or enforce) is never touched.
set -euo pipefail

USAGE="usage: install-from-release.sh validate|install <release-dir> | install-hosts <hosts.conf> | restore"
MODE="${1:?$USAGE}"
SIDECAR_DIR="${ZALO_SIDECAR_DIR:-/opt/chat/zalo-sidecar}"
HOSTS_FILE="${ZALO_HOSTS:-/etc/zalo-sandbox/hosts.conf}"
REFRESH="${ZALO_IPSET_REFRESH:-/usr/local/sbin/zalo-ipset-refresh}"
# Exact hosts outside zalo.me: jr.zaloapp.com is where a QR login's session check ends up.
EXTRA_HOSTS=" jr.zaloapp.com "
MAX_BUNDLE_BYTES=$((8 * 1024 * 1024))
MAX_HOSTS=64

REL_BUNDLE=zalo-sidecar/zalo-sidecar.cjs
REL_DIGEST=zalo-sidecar/zalo-sidecar.cjs.sha256
REL_HOSTS=zalo-sandbox/hosts.conf

die() {
	echo "install-from-release: $*" >&2
	exit 2
}

# The bundle and its digest kept by the last install that changed them go back in place; the
# running sidecar keeps its code until the API starts it again (the Go side retries on a mismatch).
if [ "$MODE" = restore ]; then
	for f in zalo-sidecar.cjs zalo-sidecar.cjs.sha256; do
		[ -f "$SIDECAR_DIR/$f.prev" ] && [ ! -L "$SIDECAR_DIR/$f.prev" ] || die "no previous $f to restore"
	done
	for f in zalo-sidecar.cjs zalo-sidecar.cjs.sha256; do
		mv -f "$SIDECAR_DIR/$f.prev" "$SIDECAR_DIR/$f"
	done
	echo "zalo sidecar bundle: restored"
	exit 0
fi
DIR="${2:?$USAGE}"

# Owner arguments only when running as root (the tests run as an ordinary user).
OWNER=()
[ "$(id -u)" -eq 0 ] && OWNER=(-o root -g root)

# Checks one host list: plain lower-case names under zalo.me (or in EXTRA_HOSTS), 1 to MAX_HOSTS of them.
validate_hosts() {
	local file="$1" count=0 line
	while IFS= read -r line || [ -n "$line" ]; do
		case "$line" in "" | \#*) continue ;; esac
		[[ "$line" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$ ]] || die "hosts.conf: not a plain lower-case name: '${line:0:80}'"
		if [ "$line" != zalo.me ] && [[ "$line" != *.zalo.me ]] && [[ "$EXTRA_HOSTS" != *" $line "* ]]; then
			die "hosts.conf: '$line' is not under zalo.me and not an approved exact host"
		fi
		count=$((count + 1))
	done <"$file"
	[ "$count" -ge 1 ] || die "hosts.conf lists no host"
	[ "$count" -le "$MAX_HOSTS" ] || die "hosts.conf lists more than $MAX_HOSTS hosts"
}

# The admin path: installs the reviewed list from /opt/chat/infra, never one from a release upload.
install_hosts() {
	local src="$1"
	[ -f "$src" ] && [ ! -L "$src" ] || die "missing or not a plain file: $src"
	validate_hosts "$src"
	install -d -m 755 "${OWNER[@]}" "$(dirname "$HOSTS_FILE")"
	if [ -f "$HOSTS_FILE" ] && cmp -s "$src" "$HOSTS_FILE"; then
		echo "firewall host list: unchanged"
		return 0
	fi
	[ ! -f "$HOSTS_FILE" ] || cp -p "$HOSTS_FILE" "$HOSTS_FILE.prev"
	install -m 644 "${OWNER[@]}" "$src" "$HOSTS_FILE.new"
	mv -f "$HOSTS_FILE.new" "$HOSTS_FILE"
	echo "firewall host list: updated"
	if [ -x "$REFRESH" ]; then
		# A failed DNS lookup makes the refresh exit 1 without removing anything; the timer retries.
		"$REFRESH" || echo "zalo-ipset-refresh reported a failed lookup; the timer will retry" >&2
	fi
}

if [ "$MODE" = install-hosts ]; then
	install_hosts "$DIR"
	exit 0
fi

[ -e "$DIR/zalo-sidecar" ] || [ -e "$DIR/zalo-sandbox" ] || {
	echo "release carries no Zalo files; nothing to install"
	exit 0
}

# Everything below reads and installs a private copy of the three files, never the release by path: a file of
# the release swapped for a symbolic link after the check would otherwise be what `install` copies. tar copies
# a link or a special file as itself (it neither follows nor reads it), and the checks then refuse it.
WORK="$(mktemp -d "${TMPDIR:-/tmp}/zalo-release.XXXXXXXX")"
trap 'rm -rf "$WORK"' EXIT
for f in "$REL_BUNDLE" "$REL_DIGEST" "$REL_HOSTS"; do
	[ -f "$DIR/$f" ] && [ ! -L "$DIR/$f" ] || die "missing or not a plain file: $f"
done
# Bounded before the copy, and again on the copy below.
[ "$(stat -c %s "$DIR/$REL_BUNDLE")" -le "$MAX_BUNDLE_BYTES" ] || die "bundle is larger than $MAX_BUNDLE_BYTES bytes"
tar -C "$DIR" -cf - "$REL_BUNDLE" "$REL_DIGEST" "$REL_HOSTS" |
	tar -C "$WORK" -xf - --no-same-owner --no-same-permissions || die "could not copy the Zalo files of the release"
BUNDLE="$WORK/$REL_BUNDLE"
DIGEST="$WORK/$REL_DIGEST"
HOSTS="$WORK/$REL_HOSTS"

validate() {
	local f
	for f in "$BUNDLE" "$DIGEST" "$HOSTS"; do
		[ -f "$f" ] && [ ! -L "$f" ] || die "missing or not a plain file: ${f#"$WORK"/}"
	done
	[ "$(stat -c %s "$BUNDLE")" -le "$MAX_BUNDLE_BYTES" ] || die "bundle is larger than $MAX_BUNDLE_BYTES bytes"
	[ "$(wc -l <"$DIGEST")" -eq 1 ] && grep -Eq '^[0-9a-f]{64}  zalo-sidecar\.cjs$' "$DIGEST" || die "the .sha256 file is not '<64 hex>  zalo-sidecar.cjs'"
	(cd "$WORK/zalo-sidecar" && sha256sum -c --status zalo-sidecar.cjs.sha256) || die "bundle does not match its .sha256 file"
	validate_hosts "$HOSTS"
}

# Puts $1 in place of $2 (kept as $2.prev) unless they are the same. Prints whether it changed.
replace_file() {
	local src="$1" dst="$2"
	if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
		return 1
	fi
	[ ! -f "$dst" ] || cp -p "$dst" "$dst.prev"
	install -m 644 "${OWNER[@]}" "$src" "$dst.new"
	mv -f "$dst.new" "$dst"
}

install_files() {
	install -d -m 755 "${OWNER[@]}" "$SIDECAR_DIR"
	local bundle_changed=0
	replace_file "$BUNDLE" "$SIDECAR_DIR/zalo-sidecar.cjs" && bundle_changed=1
	replace_file "$DIGEST" "$SIDECAR_DIR/zalo-sidecar.cjs.sha256" && bundle_changed=1
	echo "zalo sidecar bundle: $([ $bundle_changed = 1 ] && echo updated || echo unchanged)"
	# The firewall list is host configuration: compared here, installed only by install-hosts.
	if ! cmp -s "$HOSTS" "$HOSTS_FILE"; then
		echo "warning: the release's zalo-sandbox/hosts.conf differs from $HOSTS_FILE; not installed" >&2
		echo "warning: install it from an admin login: infra/chat/deploy.sh, or as root bash" \
			"/opt/chat/infra/zalo-sandbox/install-from-release.sh install-hosts /opt/chat/infra/zalo-sandbox/hosts.conf" >&2
	fi
}

case "$MODE" in
validate) validate ;;
install)
	validate
	install_files
	;;
*) die "unknown mode '$MODE'" ;;
esac
