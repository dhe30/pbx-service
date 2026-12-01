# 2026-11-30: edge SIP reply latency at peak (rtpengine / DB waits before the reply)

Not an outage: a measurement that led to two Kamailio changes (early 100 Trying, BYE relayed
before `rtpengine_delete`).

## Measurements

edge-1 sipdump (all transports), time from a request arriving at the edge to the reply the edge sends
back to that requester. Peak 20:00-20:05 UTC (cluster ~4,300 calls, media nodes 76-95 % CPU) vs.
off-peak 23:55-00:00 UTC. Milliseconds.

| reply | what runs before it | peak p95 / p99 | off-peak p95 / p99 |
|---|---|---|---|
| INVITE -> 407, REGISTER -> 401 | nothing (Kamailio alone) | 0.3 / 0.9, 0.3 / 1.4 | 0.3 / 1.7, 0.3 / 1.6 |
| REGISTER -> 200 | auth_db query (read-only DB) per REGISTER | 5.9 / 26.8 | 3.2 / 6.8 |
| INVITE -> 100 | auth / DID lookup + rtpengine offer, then t_relay | 15.9 / 47.5 | 5.4 / 9.1 |
| re-INVITE -> 100 | rtpengine offer, then t_relay | 9.7 / 41.5 | 3.1 / 7.1 |
| BYE -> 200 | rtpengine delete, relay, far side's 200 | 21.1 / 75.4 | 4.9 / 17.7 |

- Kamailio's workers are not the queue: replies it gives alone stay ~1 ms at peak.
- Every reply that waits on a blocking call gets 4-6x slower at peak. REGISTER volume was the same in
  both windows (~69k successful per 5 min on edge-1), so its slowdown is the DB read, not volume.
- rtpengine control round trips (tcpdump of :2223 on edge-1, 00:05 UTC, off-peak): offer p99 7.1,
  answer 4.4, delete 9.5 ms. Not yet captured at peak.
- pbx nodes are not the cause: edge -> pbx reply p99 is 18-50 ms on every node regardless of its
  call count (222 to 633 calls), and the ARI app's event-loop lag p99 is ~11 ms at any load.

## Changes (branch kamailio/early-100-bye-relay)

1. `request_route`: every new INVITE gets a stateless `100 Trying` right after the retransmission
   check and NATDETECT, before auth, DID lookup and the rtpengine offer. tm's own 100 only went out
   at `t_relay()`. Also stops Asterisk's 100 ms retransmissions sooner (the trigger of the 6.0.8
   orphan-transaction bug, docs/incidents/2026-11-17-orphan-transaction.md).
2. `route[WITHINDLG]`: a BYE is relayed first, then `rtpengine_delete()`.

Expected: INVITE/re-INVITE first response ~1 ms at any load; BYE -> 200 loses the delete's wait.
Post-dial delay (to 180) still includes the offer.

## Still open

- Peak capture of rtpengine control latency per media node (60 s tcpdump on :2223 at ~15:00 UTC).
- Media set 4 (media-11..13) was idle at peak; bringing it into service lowers media CPU and with it
  every rtpengine round trip.
- REGISTER: a credential cache (htable, 60-120 s expiry) would remove ~230 DB queries/s per edge.
- Compare with the grader dashboard's p95/p99: our edge adds ~6-21 ms p95 at peak.
