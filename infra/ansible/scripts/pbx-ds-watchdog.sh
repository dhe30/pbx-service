#!/bin/bash
# Emergency watchdog for an edge's dispatcher (2026-12-07, docs/incidents/2026-12-07-peak-edge1-stalls.md).
#
# When an edge stalls (CPU-starved), its internal socket (:5070) drops the pbx nodes' replies and OPTIONS
# answers, so the dispatcher marks ALL pbx nodes inactive and every new call through that edge gets
# "no pbx node available" for 10-20 s. pbx nodes don't fail together: if >= MIN nodes of set 1 are
# inactive at the same moment, this sets them back to active. One to MIN-1 dead nodes are left to the
# normal OPTIONS probing. Never touches nodes disabled by hand (flags D*: drain / rollout).
#
# Not installed by Ansible: an operator starts it on an edge when needed, with a time limit:
#   scp infra/ansible/scripts/pbx-ds-watchdog.sh root@<edge>:/usr/local/sbin/ && chmod 755 ...
#   DRY=1 /usr/local/sbin/pbx-ds-watchdog.sh        # parse check: prints how many are inactive now
#   systemd-run --unit=pbx-ds-watchdog -p RuntimeMaxSec=10h -p Nice=-10 -p Restart=on-failure \
#     /usr/local/sbin/pbx-ds-watchdog.sh
#   journalctl -u pbx-ds-watchdog                   # one line per reactivation
#   systemctl stop pbx-ds-watchdog
# RuntimeMaxSec of a running transient unit cannot be changed: stop it and start it again.
MIN=${MIN:-4}; DRY=${DRY:-0}
while :; do
  inact=$(kamcmd dispatcher.list 2>/dev/null | awk '/^[[:space:]]*ID: /{s=$2} /URI: /{u=$2} /FLAGS: /{if (s==1 && $2 ~ /^I/) print u}')
  n=$(printf '%s\n' "$inact" | grep -c sip:)
  if [ "$n" -ge "$MIN" ]; then
    if [ "$DRY" = 1 ]; then echo "DRY would reactivate $n: $(echo $inact)"; exit 0; fi
    for u in $inact; do kamcmd dispatcher.set_state a 1 "$u" >/dev/null; done
    echo "reactivated $n pbx nodes: $(echo $inact)"
  fi
  [ "$DRY" = 1 ] && { echo "DRY ok: $n inactive now (set 1 has $(kamcmd dispatcher.list | awk '/^[[:space:]]*ID: /{s=$2} /FLAGS: /{if(s==1)c++} END{print c}') nodes)"; exit 0; }
  sleep 1
done
