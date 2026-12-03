#!/bin/bash
# Dumps the chat database to /opt/chat/backups/chat-<UTC time>.dump (custom
# format, restorable with pg_restore). Runs from cron at 02:50 and before
# every migration (activate-release.sh), so a day with many releases makes
# many dumps. Kept: the newest KEEP_RECENT dumps, and the newest dump of each
# of the last KEEP_DAYS UTC days, so a busy day never pushes out the earlier
# days (the knowledge base's privacy log relies on a dump from each of the
# last 14 days). The connection comes from /opt/chat/.env through PG*
# variables, never argv.
#   backup-chat-db.sh             dump, then prune
#   BACKUP_PRUNE_ONLY=1 ...       prune only (BACKUP_DIR overrides the folder)
set -euo pipefail
DIR="${BACKUP_DIR:-/opt/chat/backups}"
KEEP_RECENT=10
KEEP_DAYS=14

# day_of prints the UTC day (YYYYMMDD) of a time given in seconds.
day_of() { date -u -d "@$1" +%Y%m%d 2>/dev/null || date -u -r "$1" +%Y%m%d; }

# prune removes every dump that is neither among the newest KEEP_RECENT nor
# the newest of a day within the last KEEP_DAYS days (by the day in its name).
prune() {
	local cutoff index=0 f day seen=" "
	cutoff="$(day_of $(($(date -u +%s) - KEEP_DAYS * 86400)))"
	# Newest first: the first dump met for a day is that day's newest.
	while IFS= read -r f; do
		[ -n "$f" ] || continue
		day="$(basename "$f")"
		day="${day:5:8}"
		index=$((index + 1))
		if [ "$index" -le "$KEEP_RECENT" ]; then
			seen="$seen$day "
			continue
		fi
		case "$seen" in
		*" $day "*) ;;
		*)
			seen="$seen$day "
			if [ "$day" -ge "$cutoff" ]; then continue; fi
			;;
		esac
		rm -f -- "$f"
	done < <(ls -1 "$DIR"/chat-*.dump 2>/dev/null | sort -r)
}

if [ "${BACKUP_PRUNE_ONLY:-}" = 1 ]; then
	prune
	exit 0
fi
# shellcheck source=/dev/null
. /opt/chat/infra/pg-env.sh
name="chat-$(date -u +%Y%m%d-%H%M%S).dump"
pg_dump --format=custom --no-owner --file "$DIR/$name.tmp"
mv "$DIR/$name.tmp" "$DIR/$name"
chmod 640 "$DIR/$name"
prune
echo "$(date -Is) backup $name ok"
