#!/bin/bash
# Activates an uploaded release on the server (run as root):
#   bash /opt/chat/infra/activate-release.sh <release-id>
# Steps: back up the database, run migrations with the new binary, install the
# release's nginx confs (chat, the host's default server that refuses unknown
# hosts, the media host once its certificate exists, the knowledge base share
# host once KB_SHARE_ORIGIN names it), switch /opt/chat/current, start or
# reload pm2 `chat-api`, wait for /healthz, the realtime route /ws, the webhook
# route /hook/, the Bot API /bot/ and (when configured) the media host and the
# share host. Every direct call to the app names its Host: the app routes by
# Host. Any failure after the switch restores the
# previous release and nginx conf, but only a previous release whose whole tree
# is root-only (root-only-tree.sh); otherwise the failed release stays and the
# script stops for an admin. Migrations are expand-only (backward
# compatible), so the previous binary keeps working on the migrated schema.
# Keeps the newest 5 releases.
set -euo pipefail

ROOT=/opt/chat
# shellcheck source=infra/chat/root-only-tree.sh
. "$ROOT/infra/root-only-tree.sh"
ID="${1:?usage: activate-release.sh <release-id>}"
[[ "$ID" =~ ^[0-9]{8}-[0-9]{6}-[0-9a-f]{12}(-dirty)?$ ]] || { echo "bad release id" >&2; exit 2; }
NEW="$ROOT/releases/$ID"
[ -x "$NEW/server" ] || { echo "release $ID not found or incomplete" >&2; exit 2; }
API=http://127.0.0.1:4600
CHAT_HOST=chat.hoandat.com
CONF=/etc/nginx/conf.d/chat.hoandat.com.conf
# The host's default server (refuses a Host no site names).
DEFAULT_CONF_NAME=chat-default-server.conf
DEFAULT_CONF="/etc/nginx/conf.d/$DEFAULT_CONF_NAME"
# The media host conf goes in only once its certificate exists (nginx -t
# fails on a missing certificate file).
MEDIA_CONF=/etc/nginx/conf.d/media-chat.hoandat.com.conf
MEDIA_CERT=/etc/letsencrypt/live/media-chat.hoandat.com/fullchain.pem
# The share host conf (nginx/<host>.conf) goes in only when KB_SHARE_ORIGIN
# names that host: until then the host may belong to another app.
SHARE_HOST="$(sed -n 's|^KB_SHARE_ORIGIN=https://||p' "$ROOT/.env" | tail -n 1)"
if [ -n "$SHARE_HOST" ] && ! [[ "$SHARE_HOST" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]]; then
	echo "KB_SHARE_ORIGIN host is not a plain host name" >&2
	exit 2
fi
SHARE_CONF=""
[ -n "$SHARE_HOST" ] && SHARE_CONF="/etc/nginx/conf.d/$SHARE_HOST.conf"
SHARE_INSTALLED=""
# The Office viewer's host conf, the same way, when KB_OFFICE_VIEWER_ORIGIN names it.
VIEW_HOST="$(sed -n 's|^KB_OFFICE_VIEWER_ORIGIN=https://||p' "$ROOT/.env" | tail -n 1)"
if [ -n "$VIEW_HOST" ] && ! [[ "$VIEW_HOST" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]]; then
	echo "KB_OFFICE_VIEWER_ORIGIN host is not a plain host name" >&2
	exit 2
fi
VIEW_CONF=""
[ -n "$VIEW_HOST" ] && VIEW_CONF="/etc/nginx/conf.d/$VIEW_HOST.conf"
VIEW_INSTALLED=""
PREV="$(readlink "$ROOT/current" 2>/dev/null || true)"

chmod -R a+rX "$NEW"

echo "== backup database"
bash "$ROOT/infra/backup-chat-db.sh"

echo "== media directory"
# The app cannot create it under root-owned /opt/chat; files stay private
# to the chat user (0750 directories, 0640 files).
MEDIA_ROOT="$(sed -n 's/^MEDIA_ROOT=//p' "$ROOT/.env" | tail -n 1)"
MEDIA_ROOT="${MEDIA_ROOT:-$ROOT/media}"
install -d -m 750 -o chat -g chat "$MEDIA_ROOT"

echo "== migrate"
sudo -u chat "$NEW/server" -role migrate -env-file "$ROOT/.env"

health() {
	for _ in $(seq 1 30); do
		if curl -fsS --max-time 2 -H "Host: $CHAT_HOST" "$API/healthz" | grep -q '"db":"connected"'; then return 0; fi
		sleep 1
	done
	return 1
}

# The realtime gateway answers a plain GET without Origin with 403 (an
# unknown route would be 404), through the app and through nginx.
realtime() {
	[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 -H "Host: $CHAT_HOST" "$API/ws")" = 403 ] || return 1
	[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$CHAT_HOST:443:127.0.0.1" "https://$CHAT_HOST/ws")" = 403 ]
}

# The webhook endpoint answers an unknown hook with 404 and the code
# hook_not_found in its JSON body (nginx's own 404 has no such body),
# through the app and through nginx.
hooks() {
	local probe='/hook/hk_AAAAAAAAAAAA/smokeprobe0000000000'
	curl -s -X POST --max-time 2 -H "Host: $CHAT_HOST" -H 'Content-Type: application/json' --data '{}' "$API$probe" | grep -q '"hook_not_found"' || return 1
	curl -s -X POST --max-time 5 --resolve "$CHAT_HOST:443:127.0.0.1" -H 'Content-Type: application/json' --data '{}' \
		"https://$CHAT_HOST$probe" | grep -q '"hook_not_found"'
}

# The Bot API answers a call without a token with 401 and the code
# unauthorized in its JSON envelope (nginx's own errors have no such body),
# through the app and through nginx.
bots() {
	curl -s --max-time 2 -H "Host: $CHAT_HOST" "$API/bot/v1/me" | grep -q '"unauthorized"' || return 1
	curl -s --max-time 5 --resolve "$CHAT_HOST:443:127.0.0.1" "https://$CHAT_HOST/bot/v1/me" | grep -q '"unauthorized"'
}

# With media configured (MEDIA_PUBLIC_URL in .env) the media host answers
# /healthz with the storage state, through the app and through nginx. A
# storage outage does not roll back a release: chat keeps working, media
# calls fail until the storage answers; it is reported as a warning.
media() {
	grep -q '^MEDIA_PUBLIC_URL=.' "$ROOT/.env" || { echo "media not configured; skipping media checks"; return 0; }
	local direct
	direct="$(curl -s --max-time 5 -H 'Host: media-chat.hoandat.com' "$API/healthz")"
	case "$direct" in *'"storage"'*) ;; *) return 1 ;; esac
	case "$direct" in *'"reachable"'*) ;; *) echo "WARNING: media storage unreachable: $direct" >&2 ;; esac
	[ -f "$MEDIA_CONF" ] || { echo "WARNING: media host conf not installed (certificate missing)" >&2; return 0; }
	[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 --resolve media-chat.hoandat.com:443:127.0.0.1 \
		https://media-chat.hoandat.com/f/smokeprobe)" = 404 ]
}

# With KB_SHARE_ORIGIN set the share site answers /healthz with "ok" and an
# unknown secret link with 404, through the app and (once its conf is
# installed) through nginx. The share host's certificate is Cloudflare's
# origin certificate, which curl does not trust: -k, the check is about
# routing.
share() {
	[ -n "$SHARE_HOST" ] || { echo "share site not configured; skipping share checks"; return 0; }
	[ "$(curl -s --max-time 5 -H "Host: $SHARE_HOST" "$API/healthz")" = ok ] || return 1
	[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "Host: $SHARE_HOST" "$API/l/smokeprobe")" = 404 ] || return 1
	[ -n "$SHARE_INSTALLED" ] || { echo "WARNING: no nginx conf for $SHARE_HOST in this release; share host not served by chat" >&2; return 0; }
	[ "$(curl -sk --max-time 5 --resolve "$SHARE_HOST:443:127.0.0.1" "https://$SHARE_HOST/healthz")" = ok ] || return 1
	[ "$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$SHARE_HOST:443:127.0.0.1" \
		"https://$SHARE_HOST/l/smokeprobe")" = 404 ]
}

# With KB_OFFICE_VIEWER_ORIGIN set the viewer host answers /healthz with "ok"
# and a bad frame ticket with 403, through the app and (once its conf is
# installed) through nginx; -k as for the share host.
viewer() {
	[ -n "$VIEW_HOST" ] || return 0
	[ "$(curl -s --max-time 5 -H "Host: $VIEW_HOST" "$API/healthz")" = ok ] || return 1
	[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "Host: $VIEW_HOST" "$API/o/smokeprobe")" = 403 ] || return 1
	[ -n "$VIEW_INSTALLED" ] || { echo "WARNING: no nginx conf for $VIEW_HOST in this release; viewer host not served by chat" >&2; return 0; }
	[ "$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$VIEW_HOST:443:127.0.0.1" \
		"https://$VIEW_HOST/o/smokeprobe")" = 403 ]
}

# The default server closes an https connection for an unknown Host (444:
# curl gets no answer, code 000); port 80 only redirects to https. A miss is
# a warning: it does not touch chat.
unknown_host() {
	[ -f "$DEFAULT_CONF" ] || return 0
	local code
	code="$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 --resolve unknown-host.invalid:443:127.0.0.1 \
		https://unknown-host.invalid/ || true)"
	[ "$code" = 000 ] || echo "WARNING: an unknown Host got HTTP $code from nginx (want no answer)" >&2
}

# Starts or reloads chat-api through the ecosystem file, so option changes
# (kill_timeout, memory cap) apply on every deploy.
start_api() { pm2 startOrReload "$ROOT/infra/ecosystem.config.cjs" --only chat-api --update-env; }

rollback() {
	echo "!! activation failed, restoring ${PREV:-nothing}" >&2
	# Root installs nginx files from the previous release: refused unless nobody but root could have
	# placed or changed anything in that tree.
	if [ -n "$PREV" ] && ! trusted_release "$PREV" "$ROOT"; then
		echo "!! $PREV is not a root-only release under $ROOT/releases; not restored, fix it from an admin login" >&2
		exit 1
	fi
	if [ -n "$PREV" ]; then
		ln -sfn "$PREV" "$ROOT/current"
		[ -f "$PREV/nginx/chat.hoandat.com.conf" ] && install -m 644 "$PREV/nginx/chat.hoandat.com.conf" "$CONF"
		if [ -f "$PREV/nginx/media-chat.hoandat.com.conf" ] && [ -f "$MEDIA_CERT" ]; then
			install -m 644 "$PREV/nginx/media-chat.hoandat.com.conf" "$MEDIA_CONF"
		else
			rm -f "$MEDIA_CONF"
		fi
		# A release before the default server keeps the one installed now: refusing unknown hosts
		# does not depend on the release.
		[ -f "$PREV/nginx/$DEFAULT_CONF_NAME" ] && install -m 644 "$PREV/nginx/$DEFAULT_CONF_NAME" "$DEFAULT_CONF"
		# The share host goes back to whatever served it before this activation (another app's
		# conf, or nothing).
		if [ -n "$SHARE_INSTALLED" ]; then
			if [ -f "$SHARE_CONF.prev" ]; then mv "$SHARE_CONF.prev" "$SHARE_CONF"; else rm -f "$SHARE_CONF"; fi
		fi
		if [ -n "$VIEW_INSTALLED" ]; then
			if [ -f "$VIEW_CONF.prev" ]; then mv "$VIEW_CONF.prev" "$VIEW_CONF"; else rm -f "$VIEW_CONF"; fi
		fi
		nginx -t && systemctl reload nginx || true
		start_api || true
	fi
	exit 1
}

echo "== nginx"
cp -p "$CONF" "$CONF.prev" 2>/dev/null || true
cp -p "$MEDIA_CONF" "$MEDIA_CONF.prev" 2>/dev/null || rm -f "$MEDIA_CONF.prev"
cp -p "$DEFAULT_CONF" "$DEFAULT_CONF.prev" 2>/dev/null || rm -f "$DEFAULT_CONF.prev"
install -m 644 "$NEW/nginx/chat.hoandat.com.conf" "$CONF"
if [ -f "$NEW/nginx/media-chat.hoandat.com.conf" ] && [ -f "$MEDIA_CERT" ]; then
	install -m 644 "$NEW/nginx/media-chat.hoandat.com.conf" "$MEDIA_CONF"
elif [ -f "$NEW/nginx/media-chat.hoandat.com.conf" ]; then
	echo "WARNING: $MEDIA_CERT missing; media host not served (see docs/deployment-guide.md)" >&2
fi
[ -f "$NEW/nginx/$DEFAULT_CONF_NAME" ] && install -m 644 "$NEW/nginx/$DEFAULT_CONF_NAME" "$DEFAULT_CONF"
if [ -n "$SHARE_HOST" ] && [ -f "$NEW/nginx/$SHARE_HOST.conf" ]; then
	cp -p "$SHARE_CONF" "$SHARE_CONF.prev" 2>/dev/null || rm -f "$SHARE_CONF.prev"
	install -m 644 "$NEW/nginx/$SHARE_HOST.conf" "$SHARE_CONF"
	SHARE_INSTALLED=1
fi
if [ -n "$VIEW_HOST" ] && [ -f "$NEW/nginx/$VIEW_HOST.conf" ]; then
	cp -p "$VIEW_CONF" "$VIEW_CONF.prev" 2>/dev/null || rm -f "$VIEW_CONF.prev"
	install -m 644 "$NEW/nginx/$VIEW_HOST.conf" "$VIEW_CONF"
	VIEW_INSTALLED=1
fi
if ! nginx -t; then
	if [ -f "$CONF.prev" ]; then mv "$CONF.prev" "$CONF"; else rm -f "$CONF"; fi
	if [ -f "$MEDIA_CONF.prev" ]; then mv "$MEDIA_CONF.prev" "$MEDIA_CONF"; else rm -f "$MEDIA_CONF"; fi
	if [ -f "$DEFAULT_CONF.prev" ]; then mv "$DEFAULT_CONF.prev" "$DEFAULT_CONF"; else rm -f "$DEFAULT_CONF"; fi
	if [ -n "$SHARE_INSTALLED" ]; then
		if [ -f "$SHARE_CONF.prev" ]; then mv "$SHARE_CONF.prev" "$SHARE_CONF"; else rm -f "$SHARE_CONF"; fi
	fi
	if [ -n "$VIEW_INSTALLED" ]; then
		if [ -f "$VIEW_CONF.prev" ]; then mv "$VIEW_CONF.prev" "$VIEW_CONF"; else rm -f "$VIEW_CONF"; fi
	fi
	echo "nginx -t failed; release not activated" >&2
	exit 1
fi

echo "== switch and start"
ln -sfn "$NEW" "$ROOT/current"
systemctl reload nginx
start_api || rollback
pm2 save >/dev/null
health || rollback
realtime || rollback
hooks || rollback
bots || rollback
media || rollback
share || rollback
viewer || rollback
unknown_host

echo "== prune"
ls -1dt "$ROOT"/releases/*/ | tail -n +6 | xargs -r rm -rf
echo "activated $ID"
