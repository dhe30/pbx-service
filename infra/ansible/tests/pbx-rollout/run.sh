#!/bin/bash
# Exercises tasks/pbx-rollout.yml against fake `asterisk` / `kamcmd` (bin/), on this machine only.
# Each case prints the play's messages, what the fakes were asked to do and whether the restart
# marker is left. Expected:
#   A  nothing pending            -> "no restart needed", no kamcmd calls, failed=0
#   B  drain times out            -> state d on both edges, then a on both; stops; marker kept
#   C  drain reaches 0 calls      -> d, counts 2,1,0, restart (fails here: no root / systemd),
#                                    node left drained with instructions; marker kept
#   D  pbx_drain=false            -> no kamcmd calls, straight to restart
#   E  only the marker (an earlier run was stopped, nothing "changed" now) -> drains and restarts
#   F  the other pbx node is drained -> refuses before draining; no state d sent
#   G  a new node (not in the edges' dispatcher list yet) -> no drain, no put-back, straight to restart
#   H  like C, with maxcalls set ("N of 160 max active calls") -> d, counts 2,1,0, restart
# Run from WSL/Linux with ansible-core:  bash infra/ansible/tests/pbx-rollout/run.sh
set -u
cd "$(dirname "$0")"
export ANSIBLE_NOCOLOR=1 ANSIBLE_LOCALHOST_WARNING=0
R=$(cd ../../tasks && pwd)/pbx-rollout.yml
both_up() { printf '  URI: sip:10.9.9.9:5060\n  FLAGS: AP\n  URI: sip:10.9.9.8:5060\n  FLAGS: AP\n' > ds.list; }
new_node() { printf '  URI: sip:10.9.9.8:5060
  FLAGS: AP
' > ds.list; }
other_down() { printf '  URI: sip:10.9.9.9:5060\n  FLAGS: AP\n  URI: sip:10.9.9.8:5060\n  FLAGS: DX\n' > ds.list; }
run() {
  name=$1; shift
  : > rollout.log
  echo "##### $name"
  ansible-playbook -i inventory.ini play.yml -e "rollout=$R" "$@" > out.txt 2>&1
  grep -E '"msg"|^fatal|failed=|FAILED - RETRYING' out.txt | cut -c1-240
  echo "--- fakes:"; cat rollout.log
  echo "--- marker: $(cat marker 2>/dev/null | tr '\n' ' ' || true)"
}
rm -f marker
both_up; echo 0 > calls; run 'A: nothing pending' -e '{"pbx_pending_restarts": []}'
both_up; echo 5 > calls; echo ari-app > marker; run 'B: drain timeout, back in service' -e '{"pbx_pending_restarts": ["ari-app"], "pbx_drain_wait_min": 0.25}'
both_up; echo 2 > calls; run 'C: drained to 0, restart (fails here), left drained' -e '{"pbx_pending_restarts": ["ari-app", "ari-app"], "pbx_drain_wait_min": 2}'
rm -f marker
both_up; echo 3 > calls; run 'D: pbx_drain=false' -e '{"pbx_pending_restarts": ["asterisk"], "pbx_drain": false}'
both_up; echo 1 > calls; printf 'asterisk\nari-app\n' > marker; run 'E: only the marker from a stopped run' -e '{"pbx_pending_restarts": [], "pbx_drain_wait_min": 1}'
other_down; echo 1 > calls; echo ari-app > marker; run 'F: other node drained: refuse' -e '{"pbx_pending_restarts": ["ari-app"]}'
new_node; echo 0 > calls; echo ari-app > marker; run 'G: new node, not in the dispatcher yet' -e '{"pbx_pending_restarts": ["asterisk", "ari-app"]}'
rm -f marker
both_up; echo 2 > calls; echo 160 > calls.max; run 'H: maxcalls output format, drained to 0' -e '{"pbx_pending_restarts": ["asterisk"], "pbx_drain_wait_min": 2}'

# ---- batches (-e pbx_batch=N; batch.ini has 4 pbx nodes 10.9.9.1-4) ------------------------------
#   I  batch 2, room left     -> d for .1 and .2 only, drained in parallel; they share the fake's
#                                call counter, so either the restart fails here (left drained) or
#                                the drain times out (back to a). Either way no second batch.
#   J  batch 3 of 4           -> refuses (more than half), nothing drained
#   K  batch 2, .3 and .4 down -> refuses before draining (no node outside the batch in service)
#   L  batch 2, nearly full   -> refuses on room (calls of all 4 > 70 % of .3 + .4 maxcalls)
all4_up() { for i in 1 2 3 4; do printf '  URI: sip:10.9.9.%s:5060\n  FLAGS: AP\n' $i; done > ds.list; }
run_batch() {
  name=$1; shift
  : > rollout.log
  echo "##### $name"
  ansible-playbook -i batch.ini play-batch.yml -e "rollout=$R" "$@" > out.txt 2>&1
  grep -E '"msg"|^fatal|failed=|FAILED - RETRYING' out.txt | cut -c1-240
  echo "--- fakes:"; grep -v 'asterisk count' rollout.log
}
P='"pbx_pending_restarts": ["ari-app"], "pbx_drain_wait_min": 1'
all4_up; echo 10 > calls; echo 160 > calls.max; run_batch 'I: batch 2, room left' -e "{$P, \"pbx_batch\": 2}"
all4_up; echo 10 > calls; run_batch 'J: batch 3 of 4: refuse' -e "{$P, \"pbx_batch\": 3}"
for i in 1 2; do printf '  URI: sip:10.9.9.%s:5060\n  FLAGS: AP\n' $i; done > ds.list
for i in 3 4; do printf '  URI: sip:10.9.9.%s:5060\n  FLAGS: DX\n' $i; done >> ds.list
echo 10 > calls; run_batch 'K: batch 2, the others drained: refuse' -e "{$P, \"pbx_batch\": 2}"
all4_up; echo 150 > calls; run_batch 'L: batch 2, nearly full: refuse' -e "{$P, \"pbx_batch\": 2}"
rm -f marker-pbx-t*

rm -f calls calls.max rollout.log out.txt ds.list marker
