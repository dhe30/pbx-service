# 2026-12-07: last-day peak: capacity added, then edge-1 stalls

The last grading day had the biggest load yet (~7,700-8,100 calls in progress from ~14:00 UTC). In the
morning we added capacity and changed how calls are spread over the nodes (branch ops/1207-capacity).
During the peak, three things raised the grader's failure count: a slow course phone agent, CPU steal
on pbx-6, and short stalls on edge-1. Everything below was changed live, without a restart.

## Capacity and dispatch (morning, committed)

- pbx-15..18 added: 18 pbx nodes, 11,520 calls of `maxcalls`.
- media-23..30 added as rtpengine set 6 (media-1..30). New calls moved to it live at 13:55:34
  (`media_rtp 6`); set 4 retired. New media nodes first ran rtpengine with its default config
  (ng on 127.0.0.1) because the role no longer restarts rtpengine: restarted by hand while idle.
- pbx node choice: new live switch `pbx.ds_alg` (kamailio.cfg.j2). 4 (round-robin) since 13:55:34
  instead of 7 (hash on the account): one large account no longer overloads one node, and the 503
  overflow that splits an account over two nodes is gone. Cost: an attended transfer whose consult
  call is on another node now tries the other nodes with `ds_select_dst`, and tm's `max_branches`
  (12) is smaller than 18 nodes, so ~5-10 % of those transfers fail ("maximum number of branches
  exceeded"). Fix at the next Kamailio restart: `max_branches` 31.
- Both edges restarted for the new config: edge-1 ~900 failed legs (6,700 TLS phones reconnected),
  edge-2 ~4,600 (its stop took 60 s, with carrier calls in progress on it). Both recovered in 2-3 min.

## 14:44-14:56: slow course phone agent, pbx-6 steal

- phone_in failures up to 108/min: one course phone host (10.0.0.242, not ours, ~1/15 of the phone
  branches) answered 5-60 s late, often after the CANCEL. The grader moved its phones to other agents
  at 14:53-14:54 ("moved from agent 2 ... (graceful)") and it stopped. Found by the per-host time
  from a branch INVITE to its first response in edge-1's log.
- us/internal ~27/min: pbx-6 had 20-27 % CPU steal from 13:20 (other VMs on its host; it stayed at
  20 % with 117 calls), load ~250, INVITE timeouts from the edges and `originate failed`. Disabled for
  new calls on both edges at 14:56 (`dispatcher.set_state d`): failures 1-5/min within a minute.
  Back in rotation at 15:19 when its steal was 1 %.

## 15:12-15:36: edge-1 stalls

- edge-1 (4 vCPU) lost a steady 26-32 % CPU to steal; CPU pressure (PSI some) ~70 %.
- In a burst, the 16 workers of the internal socket (udp :5070: everything from Asterisk) fell
  behind: queue full at 4 MB, up to ~4,000 drops/s, 1.5 M since the restart. Worker wait channels
  during a burst: half running, half in poll (rtpengine / DB replies), almost no lock waits.
- Dropped pbx replies and OPTIONS answers -> the dispatcher (`ds_mark_dst` on timeout, OPTIONS
  threshold 2) marked ALL pbx nodes inactive on edge-1 -> "no pbx node available" 100-200/min for
  10-20 s per burst -> us/internal up to ~100 failed/min. SIP p95 (BYE, re-INVITE, PDD) ~1.0-1.5 s
  from retransmissions. edge-2 carried almost nothing (92 call legs / 10 min vs 29,612) and had none.
- Trigger (found 16:43): waves of ~1,000 new TCP/TLS connections to edge-1 (passive opens 1/s ->
  90-180/s; the grader's TLS phones re-registering). TLS handshakes take the CPU the :5070 workers need.

## Live changes (all reversible, none survives a Kamailio restart)

| when (UTC) | change | revert |
|---|---|---|
| 14:13 | sipdump prune `CPUQuota=10%` (runtime, both edges) | `systemctl set-property --runtime pbx-sipdump-prune.service CPUQuota=50%` |
| 15:35 | Kamailio log level 2 -> 1 (warnings + errors), both edges | `kamcmd cfg.set_now_int core debug 2` |
| 15:37 | sipdump off on edge-1 (the hour's pcap was 20 GB after 52 min) | `kamcmd sipdump.enable 1` |
| 15:38 | `pbx-ds-watchdog` on edge-1 (infra/ansible/scripts/pbx-ds-watchdog.sh): >= 4 pbx nodes inactive at once -> set active. Restarted 15:44 with RuntimeMaxSec 10h | `systemctl stop pbx-ds-watchdog` |
| 16:58 | edge-1's 16 `tcp receiver` processes reniced to +5 (PIDs in /root/pbx-tls-reniced-pids.txt), so the UDP workers win the CPU during a TLS wave | `renice -n 0 -p $(cat /root/pbx-tls-reniced-pids.txt)` |

After the first three, edge-1 had no drops for ~15 min and failures went back to ~5-10/min (p95 BYE
~100 ms). Later bursts (16:06, 16:35, 16:42, 16:58; up to 41,000 drops/min) caused latency spikes but no
"no pbx node available": at 16:42 the watchdog reactivated 7-15 nodes several times within seconds.

## Follow-ups (need a restart or a resize: after the grading window)

- edge-1: more vCPU or a host with less steal; or move TLS phones to their own edge. An ECDSA
  certificate would make each TLS handshake cheaper.
- Kamailio: `max_branches` 31; more UDP workers on :5070 (`children` per socket); reconsider
  `ds_mark_dst` on a single INVITE timeout (one edge stall takes every pbx node out).
- Restore log level 2, sipdump and the prune's CPUQuota; stop the watchdog.
- Spread the load over both edges (carrier trunk priority, SRV weights, `edge-a`/`edge-b` choice in
  the ARI app): edge-2 is idle while edge-1 stalls.
