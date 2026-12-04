#!/usr/bin/env bash
# Builds the Office editor that Knowledge embeds (kb-office.hoandat.com, docs/kb-office.md): the tag of
# the public fork achoo254/document, which is upstream ranuts/document with our changes in its source
# (listed in that tag's NOTICE), built as upstream builds it. The output is the directory nginx serves;
# deploying it is a manual step (docs/kb-office.md, "Deploy").
# Host names here are public addresses, not secrets (// secret-approved).
#
#   build-release.sh <out-dir>
#
# Needs git, Node 24 and pnpm (corepack takes the version from upstream's packageManager). The build is
# about 556 MB. The build names the service worker caches after the build time and a hash of the
# vendored editors, so browsers drop the caches of the previous release by themselves.
set -euo pipefail

REPO=https://github.com/achoo254/document.git
TAG=v0.0.9-r3
COMMIT=92f14f7fdf9b2309301f3ef89af90da5d6350a2f
# The upstream commit the fork's tag starts from, for docs/kb-office.md.
UPSTREAM=ranuts/document@cf4e9a7f10fd8581740f453c33c01900e94dbfdf

die() {
	echo "build-release: $*" >&2
	exit 1
}

out="${1:?usage: build-release.sh <out-dir> (builds ${TAG} of ${REPO}, from ${UPSTREAM})}"
[ ! -e "$out" ] || die "$out exists"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git clone --quiet --depth 1 --branch "$TAG" "$REPO" "$work/src"
[ "$(git -C "$work/src" rev-parse HEAD)" = "$COMMIT" ] || die "tag $TAG is not commit $COMMIT"
(cd "$work/src" && pnpm install --frozen-lockfile && pnpm run build)
mv "$work/src/dist" "$out"
echo "built $out from $TAG"
