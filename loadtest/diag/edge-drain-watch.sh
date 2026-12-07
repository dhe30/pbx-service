#!/bin/sh
# Is this edge drained? Run ON the edge being drained (docs/runbooks/operations.md "Resizing an edge"):
#   wsl.exe -e bash loadtest/diag/remote.sh edge-1 sh loadtest/diag/edge-drain-watch.sh [minutes] [interval_s]
# Every interval (default 30 s, for at most `minutes`, default 10) prints the SIP requests per second
# by method (Kamailio core stats: cheap, no capture) and the open TLS / HTTPS / WS connections.
# Drained = invite, bye, register ~0 and no TLS/WS connections. What remains is normal and harmless:
# KDMQ (registration replication from the other edge, the bulk of "all"), options (pings).
# bye/ack/re-INVITEs that keep coming = calls in progress that this edge Record-Routes: wait for
# them (calls last up to ~35 min, + up to 30 min on hold), or accept that they lose hangup/hold.
set -eu
MIN=${1:-10}
IV=${2:-30}
snap() {
  kamcmd stats.get_statistics core: | sed -n 's/^core:\(rcv_requests[_a-z]*\) = \([0-9]*\)$/\1 \2/p'
}
end=$(( $(date +%s) + MIN * 60 ))
prev=$(snap)
echo "time      all/s invite   bye  ack  cancel register options | tls  https ws"
while [ "$(date +%s)" -lt "$end" ]; do
  sleep "$IV"
  cur=$(snap)
  rates=$(printf '%s\n%s\n' "$prev" "$cur" | awk -v iv="$IV" '
    { k=substr($1, 13); if (k == "") k="all"; if (seen[k]++) r[k]=($2-v[k])/iv; else v[k]=$2 }
    END { printf "%6.1f %6.1f %5.1f %4.1f %6.1f %8.1f %7.1f", r["all"], r["_invite"], r["_bye"], r["_ack"], r["_cancel"], r["_register"], r["_options"] }')
  tls=$(ss -Htn state established '( sport = :5061 )' | wc -l)
  https=$(ss -Htn state established '( sport = :443 )' | wc -l)
  ws=$(ss -Htn state established '( sport = :8080 )' | wc -l)
  echo "$(date -u +%H:%M:%S) $rates | $tls $https $ws"
  prev=$cur
done
