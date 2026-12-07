# 2026-12-07: the steady baseline of failed legs (2-7/min) at the last-day peak

Outside the incidents in [2026-12-07-peak-edge1-stalls.md](2026-12-07-peak-edge1-stalls.md), the
grader kept counting a steady ~4-5 failed legs per minute at ~3,500-3,900 calls/min, mostly in
`internal` and `us`. This file breaks that baseline down by cause, for a window of 17:27-18:42 UTC
(75 min, all 18 pbx nodes and both edges healthy), and lists what was changed.

**Main finding:** about half of the `internal` failures, and part of `inbound`/`pstn_in`, are attended
transfers whose consult call is on another pbx node and is never found. They started at 13:55, when
pbx dispatch went round-robin (`pbx.ds_alg` 4). Fixed in code on this branch. Nothing is deployed yet:
see "Deploying" below.

## Grader view (market API, 16:40-18:41 UTC, 2 h)

| bucket (grader)     | calls/min | failed/min | what it is in our records |
|---------------------|----------:|-----------:|---------------------------|
| `internal`          | ~563      | 2.46       | device call (`kind=device`) to an extension of the same account |
| `us`                | ~781      | 1.42       | device call to a US number, US vendor leg |
| `inbound`           | ~553      | 0.39 (0.55 last 30 min) | carrier call to a DID (`kind=carrier`) routed to extension / IVR / group |
| `pstn_in`           | ~870      | 0.58 (0.28 last 30 min) | carrier call from the course PSTN to a DID |
| `phone_in`          | ~1,059    | 0.21 (0 last 30 min) | our INVITE to a grader phone (ring legs) |
| `inbound_toll_free` | ~110      | ~0         | carrier call to a toll-free DID |
| `intl`              | ~14       | 0          | device call to a non-US number (all blocked `intl_disabled`, as expected) |
| `register`          | -         | ~0         | REGISTER |

Tickets in the same window: `transfer_attended` "extension N heard nothing after the transfer" (10:
Hussain Notary, White Roofing, Baker & Jones Towing...), plus `voicemail_web` / `recording` (the
upload backlog, see "Not in the chart" below).

## Causes, with counts (17:27-18:42 UTC unless noted)

### 1. Cross-node attended transfers not found: OURS, ~1.7/min (internal ~1.35, inbound ~0.33)

- Since 13:55 (`pbx.ds_alg` 4, round-robin) the transfer's consult call is usually on another pbx
  node. The node that gets the REFER sends `INVITE sip:pbx-replaces@<edge>` with the REFER's Replaces
  (conversation.ts `inviteReplaces`, once via edge-a, once via edge-b). The edge's
  `route[TO_PBX_REPLACES]` starts at the round-robin node (`ds_select_dst("1","4")`) and tries the
  next node on each 481 (`ds_next_dst`), one tm branch each. tm's `max_branches` is the core default
  12 < 18 nodes: the search stops after 12 nodes.
- Evidence:
  - edges, 60 min: `add_uac(): maximum number of branches exceeded` for 296 INVITEs on edge-1 and 100
    on edge-2 = 396, exactly the ARI app's 396 `INVITE with Replaces not taken` (cause 127) in the
    same hour.
  - ARI app "call ended" traces, 75 min: 1,124 cross-node attended transfers. 1st attempt missed in
    385 (34 %), the 2nd (other edge) missed again in 126 (33 % of those): 126 transfers declined
    (11 %), 101 on device calls between extensions (`internal`), 25 on carrier calls (`inbound` /
    `pstn_in`). Prometheus agrees: `pbx_transfers_total{kind="attended_remote_declined"}` 101/h,
    `attended_remote` 791/h.
  - A declined REFER leaves the caller on hold and the transferring phone in its consult call with
    the target: the grader's target "heard nothing after the transfer" (ticket text above).
  - Before 13:55 (`ds_alg` 7, account hash) an account's calls stayed on one node and the grader's
    `internal`/`us` failures were 0.00-0.03 % all of 12-06 and 12-07 until 13:40.
- Fixes (this branch):
  - ARI app: `inviteReplaces` retries attempts that failed fast for up to `REPLACES_ROUNDS` (3)
    rounds over the edges (6 attempts, ~100-200 ms each). Each attempt starts at another
    round-robin node, so the miss rate goes from ~11 % to ~(1/3)^6 ≈ 0.1 %. A timed-out attempt
    (node has the dialog but doesn't answer) still starts no new round. Spec tests in
    `services/ari-app/test/spec/hold-transfer.test.ts` (joined on the 4th attempt; declined after
    3 rounds of fast failures); fake Asterisk gained `Behavior.failFirst`.
  - Kamailio: core `max_branches=31` (kamailio.cfg.j2, `kamailio_max_branches`), so one search
    reaches every node. Content assertion in `configs.test.ts`; `kamailio -c` passes on all four
    rendered edges. Needs a Kamailio restart.
  - Either fix alone removes most of it. Live, reversible alternative with no deploy:
    `kamcmd cfg.set_now_int pbx ds_alg 7` on both edges (accounts back on one node, so transfers are
    local again), at the cost of the 13:55 load imbalance (pbx-4 at its cap, 503 overflow). The
    user's call: it undoes the live state chosen at 13:55.

### 2. `us` (outbound US) ~1.4/min: NOT FOUND in our records

- ARI app, 75 min, every pbx node: 0 `failed` outgoing calls, 0 vendor-leg failures
  (`pbx_vendor_leg_failures_total` 0 for causes 18/38/127 in 60 min, against ~50,000 US vendor
  legs); the only blocked outgoing calls are 522 `intl_disabled` (UK numbers; the grader's `intl`
  bucket shows 0 failures, so it expects them). No cross-node transfers on vendor calls.
- The step to ~0.2-0.3 % came at 13:55 with `ds_alg` 4 and `media_rtp` 6 (media-1..30), the same
  time as cause 1, but no SIP-level failure on our side explains it. The grader gives no per-call
  detail and opens no ticket type for it ("experience" only). Candidates not proven: silent legs on
  set-6 media nodes (the audio check `CustomerCallAudioBad` is blind on pbx-15..18 until the media
  nodes' `--pbx-peer` list is fixed: rerun the rtpengine role), grader callee agents answering late.
  Next step: payload-level audio on a short capture of US vendor legs on one set-6 node.

### 3. `internal` remainder ~1.1/min: partly explained

- Not cross-node transfers (cause 1 covers 1.35 of 2.46/min). Node-local logic that assumes an
  account's calls are on one node: router.ts `isConsultCall()` only sees conversations on its own
  node, so a consult call to an extension with forward-always is now forwarded when the held call
  is elsewhere (cannot be counted at Kamailio log level 1: those lines are INFO).
- Grader phone agents answering late / 200 OK after CANCEL (see the peak write-up, 14:44): not
  measurable at log level 1; `phone_in` was ~0 in the last 30 min, so no slow agent right now.

### 4. `inbound` / `pstn_in` remainder ~0.5/min: grader side, as before

- Blocked callers that the grader keeps redialing: 801 `blocked caller` rejections/h (403/603 per
  spec). As on 11-18 (`grader-failures-not-chart`), the grader counts some of its own blocked regular
  callers as failures. Spec-required; not ours to change.
- 25 of the 75-min carrier calls had a declined cross-node transfer: cause 1.

### Checked and harmless

- edge-1: 21,807 `t_unref(): dropping orphaned transaction without branches` in 60 min, ALL for
  CANCEL (kr=3): the CANCEL's own transaction after `t_relay_cancel` answered it. 0 for INVITE (the
  11-17 silent-call bug is INVITE orphans). edge-2 has 35 because Asterisk rings devices via edge-a.
- `status rewrite by UAS: stored: 481, received: 100` (186 + 50/h): the Replaces search's 481s.
- edge-2: 5,642/h `db_postgres_get_columns(): unhandled data type column (tenant_id) type id`
  (auth_db reading the uuid `tenant_id`): log noise only, the value arrives as a string.
- Asterisk, 60 min, all nodes: a few `Playback failed` (caller hung up during a prompt), `No audio
  available` (voicemail callers who said nothing), pbx-4 15 x maxcalls 503 (Kamailio moved those
  calls to the next node: no failed leg). One `device call flow failed`: a *98 caller hung up while a
  message played (404 on play).
- `pbx failed (N), trying next` on the edges: 13 in 60 min.

### Not in the chart, but tickets

- `upload failed; will retry on next sweep` 1,166/h across the pbx nodes: the Garage upload backlog
  (see `failure-sweep-1207` / the voicemail-first stopgap). Drives `voicemail_web` and `recording`
  tickets, not the failed-legs chart.

## Deploying (not done: needs the user's OK and a window)

| change | how | impact |
|---|---|---|
| `kamcmd cfg.set_now_int pbx ds_alg 7` (both edges) | live, instant, reversible | removes most of cause 1 now; brings back the per-account imbalance and 503 overflow of before 13:55 |
| ARI app `REPLACES_ROUNDS` | pbx rollout (drain per node, `site.yml` pbx play, ~50 min per batch of 5) | cause 1 down to ~0.1 % of cross-node transfers; no restart of Asterisk/Kamailio |
| `max_branches=31` | re-render kamailio.cfg + restart each edge | cause 1 gone; an edge restart drops its TLS phones (edge-1 ~900 failed legs, edge-2 ~4,600 this morning): after the peak only |

## Method (light, bounded)

- 60-75 min of journals only: `journalctl -u pbx-ari-app` (warnings + non-answered "call ended" +
  transfer traces) from the 18 pbx nodes through one `ssh -A` to edge-2, `journalctl -u kamailio`
  from both edges, `journalctl -u asterisk` warnings per node; Prometheus on mon-1; grader market API.
- A 3-minute `sip-history.py` read on edge-2 ran long and was stopped; afterwards edge-2's sshd
  refused our public source for a while (no route to host). edge-2 itself stayed healthy (load 2,
  Kamailio active, node_exporter up), reachable via edge-1 on its private IP.
