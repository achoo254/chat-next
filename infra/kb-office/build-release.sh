#!/usr/bin/env bash
# Builds the Office editor that Knowledge embeds (kb-office.hoandat.com, docs/kb-office.md): the pinned
# upstream ranuts/document, built as upstream ships it, then the patches listed below. The output is the
# directory nginx serves; deploying it is a manual step (docs/kb-office.md, "Deploy").
# Host names here are public addresses, not secrets (// secret-approved).
#
#   build-release.sh build <out-dir>   clone, verify the commit, build, patch, write <out-dir>
#   build-release.sh patch <dist-dir>  apply the patches to an unpatched build in place
#
# Needs git, Node 24 and pnpm (corepack takes the version from upstream's packageManager). The build is
# about 556 MB. Every patch checks that it changes exactly what it expects and stops otherwise, so a new
# upstream version cannot be patched blindly.
set -euo pipefail

TAG=v0.0.9
COMMIT=cf4e9a7f10fd8581740f453c33c01900e94dbfdf
# The release this script makes: bump REVISION and CACHE_VERSION together whenever a patch changes, so
# browsers drop the service worker caches of the previous one.
REVISION=r2
CACHE_VERSION=1796282409
UPSTREAM_VENDOR_VERSION=f1e16fc058ce
VENDOR_VERSION=f1e16fc058r2

die() {
	echo "build-release: $*" >&2
	exit 1
}

# replace_once <file> <old> <new>: the old text must occur exactly once.
replace_once() {
	python3 - "$@" <<'EOF'
import sys
path, old, new = sys.argv[1:4]
text = open(path, encoding="utf-8").read()
count = text.count(old)
if count != 1:
    sys.exit(f"{path}: expected one {old!r}, found {count}")
open(path, "w", encoding="utf-8").write(text.replace(old, new))
EOF
}

patch_dist() {
	local dist="$1"
	[ -f "$dist/sw.js" ] && [ -f "$dist/sdkjs/common/AllFonts.js" ] || die "$dist is not an editor build"

	# Calibri bold and italic (the default Word heading style) were drawn with the OpenSymbol font, as the
	# font table gave Calibri its regular face only. Map all four faces to Carlito's files; only this row
	# changes, since font_selection refers to fonts by their position in the table.
	replace_once "$dist/sdkjs/common/AllFonts.js" '["Calibri",115,0,-1,-1,-1,-1,-1,-1]' '["Calibri",115,0,114,0,112,0,113,0]'

	# New cache names, so installed service workers fetch the patched files instead of keeping old ones.
	python3 - "$dist/sw.js" "$CACHE_VERSION" "$UPSTREAM_VENDOR_VERSION" "$VENDOR_VERSION" <<'EOF'
import re, sys
path, cache, vendor_old, vendor_new = sys.argv[1:5]
text = open(path, encoding="utf-8").read()
text, n1 = re.subn(r"CACHE_VERSION = '(\d+)'\.includes\('PLACEHOLDER'\) \? 'dev-' \+ Date\.now\(\) : '\1'",
                   f"CACHE_VERSION = '{cache}'.includes('PLACEHOLDER') ? 'dev-' + Date.now() : '{cache}'", text)
old = f"VENDOR_VERSION = '{vendor_old}'.includes('PLACEHOLDER') ? 'dev' : '{vendor_old}'"
n2 = text.count(old)
text = text.replace(old, f"VENDOR_VERSION = '{vendor_new}'.includes('PLACEHOLDER') ? 'dev' : '{vendor_new}'")
if n1 != 1 or n2 != 1:
    sys.exit(f"{path}: expected one CACHE_VERSION and one VENDOR_VERSION {vendor_old}, found {n1} and {n2}")
open(path, "w", encoding="utf-8").write(text)
EOF

	# AGPL-3.0 section 5a: the build says it was modified, when, and where the changes are published.
	cat >>"$dist/NOTICE" <<EOF

Modified for hoandat.com on 2026-12-03: ranuts/document ${TAG} (${COMMIT}) as release ${TAG}-${REVISION}.
- sdkjs/common/AllFonts.js: Calibri maps its bold, italic and bold italic faces to the Carlito files.
- sw.js: cache names changed so browsers reload the patched files.
The changes are published at https://github.com/achoo254/chat-next/blob/main/infra/kb-office/build-release.sh
EOF
	echo "patched $dist as ${TAG}-${REVISION}"
}

build() {
	local out="$1"
	[ ! -e "$out" ] || die "$out exists"
	local work
	work="$(mktemp -d)"
	trap 'rm -rf "$work"' EXIT
	git clone --quiet --depth 1 --branch "$TAG" https://github.com/ranuts/document.git "$work/src"
	[ "$(git -C "$work/src" rev-parse HEAD)" = "$COMMIT" ] || die "tag $TAG is not commit $COMMIT"
	(cd "$work/src" && pnpm install --frozen-lockfile && pnpm run build)
	patch_dist "$work/src/dist"
	mv "$work/src/dist" "$out"
	echo "built $out"
}

case "${1:-}" in
build) build "${2:?usage: build-release.sh build <out-dir>}" ;;
patch) patch_dist "${2:?usage: build-release.sh patch <dist-dir>}" ;;
*) die "usage: build-release.sh build <out-dir> | patch <dist-dir>" ;;
esac
