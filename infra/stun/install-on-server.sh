#!/bin/bash
# Admin setup of stun-responder on the server, run as root from an admin login (infra/stun/deploy.sh streams it over
# SSH; never run it from a CI upload):
#   bash install-on-server.sh <dir>
# <dir> holds stun-responder.service and activate-incoming.sh from a checkout of infra/stun. Creates the system user
# `stun`, installs the systemd unit (daemon-reload, enable; a running service restarts when its unit changed) and the
# activation command /usr/local/sbin/stun-activate-incoming that `chat-deploy` may run through sudo. The binary itself
# is installed by that activation, which never installs the unit or this command: a release cannot change the host.
# It never changes firewall rules, nginx, DNS or any other service.
set -euo pipefail

dir="${1:?usage: install-on-server.sh <dir with stun-responder.service and activate-incoming.sh>}"
UNIT=/etc/systemd/system/stun-responder.service
ACTIVATE=/usr/local/sbin/stun-activate-incoming

[ "$(id -u)" = 0 ] || { echo "install-on-server: must run as root" >&2; exit 1; }
for f in stun-responder.service activate-incoming.sh; do
  [ -s "$dir/$f" ] || { echo "install-on-server: missing $f in $dir" >&2; exit 1; }
done
bash -n "$dir/activate-incoming.sh" || { echo "install-on-server: activate-incoming.sh does not parse" >&2; exit 1; }

if ! id stun >/dev/null 2>&1; then
  nologin="$(command -v nologin || echo /sbin/nologin)"
  useradd --system --no-create-home --home-dir / --shell "$nologin" stun
  echo "created system user stun"
fi

unit_changed=0
if ! cmp -s "$dir/stun-responder.service" "$UNIT"; then
  install -o root -g root -m 644 "$dir/stun-responder.service" "$UNIT"
  unit_changed=1
  echo "installed $UNIT"
fi
install -o root -g root -m 755 "$dir/activate-incoming.sh" "$ACTIVATE"
echo "installed $ACTIVATE"
if command -v restorecon >/dev/null 2>&1; then
  restorecon "$UNIT" "$ACTIVATE"
fi

systemctl daemon-reload
systemctl enable stun-responder.service
# A unit change takes effect now when the service already runs; before the first install it starts on activation.
if [ "$unit_changed" = 1 ]; then
  systemctl try-restart stun-responder.service
fi
echo "install-on-server: done"
