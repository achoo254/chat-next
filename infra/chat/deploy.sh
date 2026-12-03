#!/bin/bash
# Builds chat on this machine and deploys it to the shared server .65:
#   SSH_TARGET=<user>@<SERVER_65_IP> SSH_OPTS="-i <key> -p <SSH_PORT> -o IdentitiesOnly=yes" bash infra/chat/deploy.sh
# (see .claude/skills/chat-ops-prod/SKILL.md for loading the key). Never
# builds on the server. The release id is <UTC time>-<commit 12 chars>; the
# commit must be clean and already on origin/main. The server activates
# it with infra/chat/activate-release.sh, which rolls back on failure.
# This is the admin path for what a CI release cannot change: it syncs
# infra/chat/ to the root-owned /opt/chat/infra (scripts, the reviewed nginx
# conf) and installs the Zalo firewall host list. After it, when
# activate-incoming.sh changed, reinstall the sudo command:
#   bash /opt/chat/infra/setup-deploy-user.sh < /dev/null
set -euo pipefail
cd "$(dirname "$0")/../.."

SSH_TARGET="${SSH_TARGET:?set SSH_TARGET, e.g. <user>@<SERVER_65_IP>}"
SSH="ssh ${SSH_OPTS:-}"
ROOT=/opt/chat

# The release must be exactly a commit that is already on origin/main.
if [ -n "$(git status --porcelain)" ]; then
	echo "working tree is not clean: commit or stash first (git status)" >&2
	exit 1
fi
git fetch --quiet origin main
if ! git merge-base --is-ancestor HEAD origin/main; then
	echo "HEAD $(git rev-parse --short HEAD) is not on origin/main: push it first" >&2
	exit 1
fi
commit="$(git rev-parse --short=12 HEAD)"
id="$(date -u +%Y%m%d-%H%M%S)-$commit"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
rel="$out/$id"
mkdir -p "$rel"

echo "== build web"
pnpm --filter @app/web build
cp -R apps/web/dist "$rel/web"

echo "== build server (linux/amd64, static)"
(cd server && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "$rel/server" ./cmd/server)

cp -R infra/chat/nginx "$rel/nginx"
# The reviewed Zalo sidecar bundle and the firewall host list go with the release; the server checks them.
mkdir -p "$rel/zalo-sidecar" "$rel/zalo-sandbox"
cp server/internal/bridge/adapters/zalo/sidecar/dist/zalo-sidecar.cjs server/internal/bridge/adapters/zalo/sidecar/dist/zalo-sidecar.cjs.sha256 "$rel/zalo-sidecar/"
cp infra/chat/zalo-sandbox/hosts.conf "$rel/zalo-sandbox/"
echo "$id" >"$rel/RELEASE"

echo "== upload release $id"
$SSH "$SSH_TARGET" "install -d -m 755 $ROOT/releases $ROOT/infra"
rsync -rltz -e "$SSH" "$rel/" "$SSH_TARGET:$ROOT/releases/$id/"
rsync -rltz --delete -e "$SSH" infra/chat/ "$SSH_TARGET:$ROOT/infra/"

# A binary built on Windows carries no executable bit, and rsync without -p
# keeps that; the release is only activated when the server binary runs.
$SSH "$SSH_TARGET" "chmod 755 $ROOT/releases/$id/server"

echo "== activate"
# The sidecar bundle goes in before the API restarts, which starts the sidecar from it; a failed
# activation puts the previous bundle back when this install changed it.
zalo_out="$($SSH "$SSH_TARGET" "bash $ROOT/infra/zalo-sandbox/install-from-release.sh install $ROOT/releases/$id")"
echo "$zalo_out"
if ! $SSH "$SSH_TARGET" "bash $ROOT/infra/activate-release.sh '$id'"; then
	[[ "$zalo_out" != *"bundle: updated"* ]] || $SSH "$SSH_TARGET" "bash $ROOT/infra/zalo-sandbox/install-from-release.sh restore"
	exit 1
fi
# The firewall host list is host configuration: only this root deploy installs it, from the synced infra copy.
$SSH "$SSH_TARGET" "bash $ROOT/infra/zalo-sandbox/install-from-release.sh install-hosts $ROOT/infra/zalo-sandbox/hosts.conf"
