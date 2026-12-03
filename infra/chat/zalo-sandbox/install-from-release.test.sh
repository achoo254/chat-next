#!/bin/bash
# Tests for install-from-release.sh: what it installs, and above all what it refuses.
#   bash infra/chat/zalo-sandbox/install-from-release.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/install-from-release.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fails=0

pass() { echo "ok   - $1"; }
fail() {
	echo "FAIL - $1"
	fails=$((fails + 1))
}

# A release directory with a valid bundle and the given host lines.
make_release() {
	local dir="$1"
	shift
	rm -rf "$dir"
	mkdir -p "$dir/zalo-sidecar" "$dir/zalo-sandbox"
	printf 'bundle %s\n' "$RANDOM$RANDOM" >"$dir/zalo-sidecar/zalo-sidecar.cjs"
	# The file is "<digest>  <name>" as on Linux; Git Bash's sha256sum writes " *" for binary mode.
	(cd "$dir/zalo-sidecar" && sha256sum zalo-sidecar.cjs | sed 's/ \*/  /' >zalo-sidecar.cjs.sha256)
	printf '%s\n' "$@" >"$dir/zalo-sandbox/hosts.conf"
}

# Runs the script against a fresh set of destinations; $1 is the mode, $2 the release (or, for
# install-hosts, the host list).
run() {
	ZALO_SIDECAR_DIR="$WORK/dest/sidecar" ZALO_HOSTS="$WORK/dest/etc/hosts.conf" ZALO_IPSET_REFRESH="$WORK/refresh.sh" \
		bash "$SCRIPT" "$1" "$2" >"$WORK/out.txt" 2>&1
}

printf '#!/bin/bash\necho refreshed >>"%s/refresh.log"\n' "$WORK" >"$WORK/refresh.sh"
chmod +x "$WORK/refresh.sh"

GOOD=(zalo.me id.zalo.me chat.zalo.me ws12-msg.chat.zalo.me jr.zaloapp.com "# a comment" "")

# 1. A release without Zalo files changes nothing.
mkdir -p "$WORK/plain"
if run install "$WORK/plain" && [ ! -e "$WORK/dest" ]; then pass "a release without Zalo files installs nothing"; else fail "a release without Zalo files installs nothing"; fi

# 2. A good release installs its bundle; its host list is only compared (a warning), never installed.
make_release "$WORK/r1" "${GOOD[@]}"
if run install "$WORK/r1" &&
	cmp -s "$WORK/r1/zalo-sidecar/zalo-sidecar.cjs" "$WORK/dest/sidecar/zalo-sidecar.cjs" &&
	cmp -s "$WORK/r1/zalo-sidecar/zalo-sidecar.cjs.sha256" "$WORK/dest/sidecar/zalo-sidecar.cjs.sha256" &&
	[ ! -e "$WORK/dest/etc/hosts.conf" ] && [ ! -e "$WORK/refresh.log" ] &&
	grep -q "warning: the release's zalo-sandbox/hosts.conf differs" "$WORK/out.txt"; then pass "a release installs its bundle and only warns about its host list"; else fail "a release installs its bundle and only warns about its host list"; fi

# 3. install-hosts (the admin path) installs a host list and refreshes the addresses.
if run install-hosts "$WORK/r1/zalo-sandbox/hosts.conf" &&
	cmp -s "$WORK/r1/zalo-sandbox/hosts.conf" "$WORK/dest/etc/hosts.conf" &&
	[ "$(wc -l <"$WORK/refresh.log")" -eq 1 ]; then pass "install-hosts installs the list and refreshes"; else fail "install-hosts installs the list and refreshes"; fi

# 4. The same release and list again change nothing, warn about nothing and do not refresh.
if run install "$WORK/r1" && grep -q "unchanged" "$WORK/out.txt" && ! grep -q warning "$WORK/out.txt" &&
	run install-hosts "$WORK/r1/zalo-sandbox/hosts.conf" && grep -q "unchanged" "$WORK/out.txt" &&
	[ "$(wc -l <"$WORK/refresh.log")" -eq 1 ]; then pass "the same release and list again are unchanged and not refreshed"; else fail "the same release and list again are unchanged and not refreshed"; fi

# 5. A new release replaces the bundle (old one kept as .prev) and leaves the installed host list alone.
cp "$WORK/dest/sidecar/zalo-sidecar.cjs" "$WORK/old-bundle"
cp "$WORK/dest/etc/hosts.conf" "$WORK/old-hosts"
make_release "$WORK/r2" "${GOOD[@]}" ws1-msg.chat.zalo.me
if run install "$WORK/r2" &&
	cmp -s "$WORK/r2/zalo-sidecar/zalo-sidecar.cjs" "$WORK/dest/sidecar/zalo-sidecar.cjs" &&
	cmp -s "$WORK/old-bundle" "$WORK/dest/sidecar/zalo-sidecar.cjs.prev" &&
	cmp -s "$WORK/old-hosts" "$WORK/dest/etc/hosts.conf" &&
	[ "$(wc -l <"$WORK/refresh.log")" -eq 1 ]; then pass "a new release replaces the bundle and leaves the host list alone"; else fail "a new release replaces the bundle and leaves the host list alone"; fi

# 6. install-hosts with a changed list keeps the old one as .prev and refreshes.
if run install-hosts "$WORK/r2/zalo-sandbox/hosts.conf" &&
	cmp -s "$WORK/r2/zalo-sandbox/hosts.conf" "$WORK/dest/etc/hosts.conf" &&
	cmp -s "$WORK/old-hosts" "$WORK/dest/etc/hosts.conf.prev" &&
	[ "$(wc -l <"$WORK/refresh.log")" -eq 2 ]; then pass "install-hosts replaces the list, keeps .prev and refreshes"; else fail "install-hosts replaces the list, keeps .prev and refreshes"; fi

# 7. Hosts that must be refused, each in its own release and by install-hosts; nothing may change.
snapshot() { cat "$WORK/dest/sidecar/zalo-sidecar.cjs" "$WORK/dest/etc/hosts.conf"; }
before="$(snapshot)"
for bad in evil.com zaloapp.com x.jr.zaloapp.com chat.zaloapp.com zalo.me.evil.com notzalo.me ID.ZALO.ME 10.0.0.1 "zalo.me." "a b.zalo.me" "-x.zalo.me" "chat.zalo.me/x" "*.zalo.me"; do
	make_release "$WORK/bad" zalo.me "$bad"
	if run install "$WORK/bad"; then fail "refuses host '$bad'"; elif [ "$(snapshot)" != "$before" ]; then fail "host '$bad' refused but something changed"; else pass "refuses host '$bad'"; fi
	if run install-hosts "$WORK/bad/zalo-sandbox/hosts.conf"; then fail "install-hosts refuses host '$bad'"; elif [ "$(snapshot)" != "$before" ]; then fail "install-hosts refused '$bad' but something changed"; else pass "install-hosts refuses host '$bad'"; fi
done

# 8. A host list with no host, with a carriage return, or with too many hosts.
make_release "$WORK/bad" "# only a comment"
if run install "$WORK/bad"; then fail "refuses a list with no host"; else pass "refuses a list with no host"; fi
make_release "$WORK/bad" zalo.me
printf 'id.zalo.me\r\n' >>"$WORK/bad/zalo-sandbox/hosts.conf"
if run install "$WORK/bad"; then fail "refuses a carriage return"; else pass "refuses a carriage return"; fi
many=()
for i in $(seq 1 70); do many+=("ws$i-msg.chat.zalo.me"); done
make_release "$WORK/bad" "${many[@]}"
if run install "$WORK/bad"; then fail "refuses more than 64 hosts"; else pass "refuses more than 64 hosts"; fi

# 9. A bundle that does not match its digest, a malformed digest, a missing file.
make_release "$WORK/bad" "${GOOD[@]}"
echo tampered >>"$WORK/bad/zalo-sidecar/zalo-sidecar.cjs"
if run install "$WORK/bad"; then fail "refuses a bundle that does not match its digest"; else pass "refuses a bundle that does not match its digest"; fi
make_release "$WORK/bad" "${GOOD[@]}"
echo "not a digest" >"$WORK/bad/zalo-sidecar/zalo-sidecar.cjs.sha256"
if run install "$WORK/bad"; then fail "refuses a malformed digest"; else pass "refuses a malformed digest"; fi
make_release "$WORK/bad" "${GOOD[@]}"
rm "$WORK/bad/zalo-sandbox/hosts.conf"
if run install "$WORK/bad"; then fail "refuses a release with a missing file"; else pass "refuses a release with a missing file"; fi

# 10. A symbolic link in place of the bundle (skipped where links cannot be made).
make_release "$WORK/bad" "${GOOD[@]}"
mv "$WORK/bad/zalo-sidecar/zalo-sidecar.cjs" "$WORK/real.cjs"
if ln -s "$WORK/real.cjs" "$WORK/bad/zalo-sidecar/zalo-sidecar.cjs" 2>/dev/null && [ -L "$WORK/bad/zalo-sidecar/zalo-sidecar.cjs" ]; then
	if run install "$WORK/bad"; then fail "refuses a symbolic link"; else pass "refuses a symbolic link"; fi
else
	echo "skip - symbolic links cannot be made here"
fi

# 11. validate alone installs nothing.
rm -rf "$WORK/dest"
make_release "$WORK/r3" "${GOOD[@]}"
if run validate "$WORK/r3" && [ ! -e "$WORK/dest" ]; then pass "validate alone installs nothing"; else fail "validate alone installs nothing"; fi

# 12. After a refusal the destinations still hold the last good release.
run install "$WORK/r1" >/dev/null
run install-hosts "$WORK/r1/zalo-sandbox/hosts.conf" >/dev/null
before="$(snapshot)"
make_release "$WORK/bad" zalo.me evil.com
run install "$WORK/bad" >/dev/null
if [ "$(snapshot)" = "$before" ]; then pass "a refused release leaves the last good files in place"; else fail "a refused release leaves the last good files in place"; fi

# 13. A named pipe in place of the bundle is refused at once (nothing reads it, so nothing hangs); skipped
# where pipes cannot be made.
make_release "$WORK/bad" "${GOOD[@]}"
rm "$WORK/bad/zalo-sidecar/zalo-sidecar.cjs"
if mkfifo "$WORK/bad/zalo-sidecar/zalo-sidecar.cjs" 2>/dev/null && [ -p "$WORK/bad/zalo-sidecar/zalo-sidecar.cjs" ]; then
	timeout 20 env ZALO_SIDECAR_DIR="$WORK/dest/sidecar" ZALO_HOSTS="$WORK/dest/etc/hosts.conf" ZALO_IPSET_REFRESH="$WORK/refresh.sh" \
		bash "$SCRIPT" install "$WORK/bad" >"$WORK/out.txt" 2>&1
	status=$?
	if [ "$status" -eq 0 ]; then fail "refuses a named pipe"; elif [ "$status" -eq 124 ]; then fail "a named pipe hangs the install"; else pass "refuses a named pipe"; fi
else
	echo "skip - named pipes cannot be made here"
fi

# 14. A directory in place of the bundle is refused.
make_release "$WORK/bad" "${GOOD[@]}"
rm "$WORK/bad/zalo-sidecar/zalo-sidecar.cjs"
mkdir "$WORK/bad/zalo-sidecar/zalo-sidecar.cjs"
if run install "$WORK/bad"; then fail "refuses a directory as the bundle"; else pass "refuses a directory as the bundle"; fi

# 15. What is installed is the private copy that was checked, and that copy is gone afterwards, after a
# success as after a refusal.
mkdir -p "$WORK/tmp"
make_release "$WORK/r4" "${GOOD[@]}"
if TMPDIR="$WORK/tmp" run install "$WORK/r4" && cmp -s "$WORK/r4/zalo-sidecar/zalo-sidecar.cjs" "$WORK/dest/sidecar/zalo-sidecar.cjs" &&
	[ -z "$(ls -A "$WORK/tmp")" ]; then pass "installs from a private copy and removes it"; else fail "installs from a private copy and removes it"; fi
make_release "$WORK/bad" zalo.me evil.com
TMPDIR="$WORK/tmp" run install "$WORK/bad"
if [ -z "$(ls -A "$WORK/tmp")" ]; then pass "a refusal removes the private copy"; else fail "a refusal removes the private copy"; fi

# 16. The installed files are not linked to the release: changing the release afterwards changes nothing.
before="$(cat "$WORK/dest/sidecar/zalo-sidecar.cjs")"
echo changed >>"$WORK/r4/zalo-sidecar/zalo-sidecar.cjs"
if [ "$(cat "$WORK/dest/sidecar/zalo-sidecar.cjs")" = "$before" ]; then pass "the installed bundle is independent of the release"; else fail "the installed bundle is independent of the release"; fi

# 17. After a failed activation, restore puts back the bundle the last updating install replaced, once.
make_release "$WORK/r5" "${GOOD[@]}"
make_release "$WORK/r6" "${GOOD[@]}"
run install "$WORK/r5"
if run install "$WORK/r6" && grep -q "bundle: updated" "$WORK/out.txt" && run restore "" &&
	cmp -s "$WORK/r5/zalo-sidecar/zalo-sidecar.cjs" "$WORK/dest/sidecar/zalo-sidecar.cjs" &&
	cmp -s "$WORK/r5/zalo-sidecar/zalo-sidecar.cjs.sha256" "$WORK/dest/sidecar/zalo-sidecar.cjs.sha256" &&
	[ ! -e "$WORK/dest/sidecar/zalo-sidecar.cjs.prev" ]; then pass "restore puts the previous bundle back"; else fail "restore puts the previous bundle back"; fi
if run restore ""; then fail "restore with nothing kept is refused"; else pass "restore with nothing kept is refused"; fi

echo
if [ "$fails" -eq 0 ]; then echo "all passed"; else echo "$fails failed"; fi
exit "$fails"
