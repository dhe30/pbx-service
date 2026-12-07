# Operations runbook (production)

Moved out of README §2 (2026-12-07). Day-to-day changes to the deployed system: pbx deploys and
drains, adding and resizing nodes, media groups, edge drains. Commands run from `infra/ansible/`.

- **pbx deploys drain by themselves.** Restarting Asterisk or the call app drops that node's
  calls, so `--limit pbx` installs everything first and then, one node at a time, only if a
  restart is needed (`infra/ansible/tasks/pbx-rollout.yml`):
  1. dispatcher state `d` for the node on both edges (no new calls; `d`, not `i`, which the
     edges' pings switch back on),
  2. waits for 0 calls (prints the count and the longest call at the start, then "retries left"
     every 15 s; calls can last ~35 min, so a code deploy can take that long per node),
  3. restarts, waits for the call app's `/health`, sets state `a` on both edges, next node.

  Changes to `pjsip`, `extensions`, `rtp`, `musiconhold`, `indications`, `logger` or `prometheus`
  configs are **reloaded live** and need no drain; `asterisk.conf`, `modules.conf`, `ari.conf`,
  `http.conf`, a new Asterisk version and call-app code need a restart. Options:
  `-e pbx_drain_wait_min=60` (default 45); on a timeout the node goes back in service and the play
  stops, or `-e pbx_drain_on_timeout=deploy` restarts anyway (drops the remaining calls);
  `-e pbx_drain=false` restarts without draining (emergency). `-e pbx_batch=N` drains N nodes at
  once (at most half the pbx nodes): the guards then count only nodes outside the batch, the play
  refuses if every current call wouldn't fit in 70 % of the other nodes' maxcalls
  (`pbx_batch_max_full`), and a failure on any node stops the batches after it. Off-peak only:
  each batch re-hashes which node an account's new calls go to (attended transfers across the
  switch may cross nodes). If a restart fails the node is left
  drained, and the message says how to put it back (`kamcmd dispatcher.set_state a 1
  sip:<pbx-ip>:5060` on both edges).
- **Stopped a pbx deploy halfway (Ctrl+C, timeout, failed restart)?** Just re-run it. A restart
  that didn't happen yet is remembered on the node (`/var/lib/pbx-restart-pending`), so the
  re-run drains and restarts it even though nothing "changed" any more. The rollout also refuses
  to drain a node while the other pbx node is out of service (that would leave no pbx node): put
  the other one back first.
- **Adding a pbx node:** add it to `[pbx]`, then `firewall.yml` (every node's `@cluster`),
  `--limit db` (Patroni's `pg_hba`, reloaded live), `--limit <new node>` (installs and starts it;
  the edges don't route to it yet, so the rollout skips the drain), `--limit edge` (dispatcher
  list and Kamailio's internal hops: Kamailio restarts, one edge at a time), `--limit mon` and
  `call-audio.yml` (the media nodes' audio monitor learns which peers are Asterisk; restarts only
  pbx-call-audio, never rtpengine). Adding a node re-hashes which node each account's calls go to (dispatcher algorithm 7): for a
  few minutes an attended transfer between a call from before and one from after may cross nodes.
  **Without restarting anything** (peak hours, or an edge holding TLS phones that won't reconnect):
  `patroni-config.yml` instead of `--limit db` (only Patroni's config + live reload; the full data
  tier play also downloads etcd/Garage and can restart them), and `dispatcher.yml` instead of
  `--limit edge` (only the dispatcher list + `kamcmd dispatcher.reload`). What stays stale until the
  next edge deploy: `private_hops` in kamailio.cfg (100 ms retransmits toward that node). Done this
  way for pbx-4/pbx-5 on 2026-11-23.
  Traps seen that day: (1) an interrupted run can leave `/etc/nftables.conf` written but never
  loaded, and later runs report "ok": compare `nft list set inet filter cluster` with the file;
  (2) new VMs may reach only the Debian mirror: copy `/usr/src/asterisk-<version>` (the role then
  skips the download), the `nodejs` package files (the ari_app role skips NodeSource when the right
  Node major is installed) and `/root/.npm` (+ `prefer-offline=true` in `/root/.npmrc`) from a
  running pbx node; (3) when SSH to the public IPs is lossy, run Ansible from mon-1 (private
  network) instead of from a laptop.
- **Resizing pbx nodes** (more vCPUs = more calls: maxcalls is 80 per vCPU): `pbx-resize.yml`, one
  node at a time, off-peak (it refuses 11-23 UTC unless `-e resize_allow_peak=true`, and refuses
  when the other nodes are already over 70 % of their maxcalls). Run it on mon-1:
  `ansible-playbook pbx-resize.yml --ask-vault-pass --limit pbx-1 -e resize_vcpus=8` (8 = the
  vCPUs of the target plan; read them off Clanode's resize page). It drains the node, waits for
  0 calls, then **pauses**: resize the VM in Clanode, wait for Running, press Enter. It then checks
  the vCPUs and that the private IP did not change, writes maxcalls into `asterisk.conf`, restarts
  Asterisk + the call app, waits for `/health` and puts the node back. A node already at the size is
  skipped (re-runs resume). Stopped before the resize: the node is put back. Stopped after it: the
  node stays drained; re-run the same command (it finishes a node left drained at the new size).
  Remove a stale `asterisk_maxcalls=` from the node's inventory line first, or it wins. The resize
  does not change the dispatcher hash (same nodes), so calls keep their node. First used for
  pbx-1..3 4G -> 16G (8 vCPU, maxcalls 640) on 2026-11-24.
  If the drain times out, the run lists the calls still up (channel, caller, seconds up) before it
  puts the node back: wait longer (`-e pbx_drain_wait_min=90`) or hang the stuck one up
  (`asterisk -rx 'channel request hangup <channel>'`).
- **Changing maxcalls** (no resize): the cap is `asterisk_calls_per_vcpu` x vCPUs
  (`group_vars/all/main.yml`, 80). Asterisk reads it only at startup, so every node needs a drain
  and a restart. Change the value in `group_vars` (commit it, so a later `site.yml` doesn't put the
  old one back), then `ansible-playbook pbx-resize.yml --ask-vault-pass -e maxcalls_apply=true`,
  off-peak: one node at a time, the same guards as a resize, only nodes whose `asterisk.conf`
  would change are drained, and each is put back after `/health` and the new limit check. A drain
  that times out puts the node back with the old cap. Raise it only when media can carry the
  calls: at the 2026-11-24 05:46 peak pbx-1..3 were at 640 with 61-67 % CPU while media-1..3 ran
  92-99 %; the cap is what turns overload into a 503 instead of silent audio. 100 per vCPU once
  every media node has 8 vCPU.
- **Resizing db nodes** (Postgres + Patroni, etcd and Garage on each; 1 vCPU saturated at the
  2026-11-24 05:40 ramp): `db-resize.yml`, one node at a time, off-peak (same 11-23 UTC guard and
  override). Never two db nodes down at once: that loses the etcd and Garage quorums and Patroni
  stops all writes. Run it on mon-1 (or WSL), in inventory order:
  1. Dry run first (validates the vault, etcd, Garage and that the rendered `patroni.yml` differs
     only in memory lines): `ansible-playbook db-resize.yml --ask-vault-pass --limit db-1 -e
     resize_vcpus=1`. A node already at the size only gets that check; nothing restarts.
  2. `ansible-playbook db-resize.yml --ask-vault-pass -e resize_vcpus=<vCPUs of the plan>`.
     Per node: guards (Patroni has every member, one Leader, replicas streaming within 16 MB; etcd
     healthy on all three; Garage sees all three; the Garage Volume is mounted). A Leader is
     switched over to the sync standby first (~5 s of write pause). Then tag `nosync` + reload
     (Patroni moves synchronous replication elsewhere, so no COMMIT waits on a node that is going
     away), stop Patroni, and **pause**: resize in Clanode, keep the Volume attached, wait for
     Running, press Enter. After the reboot: vCPUs, address and Volume checked, etcd / Patroni /
     Garage whole again, `patroni.yml` re-rendered (`shared_buffers` 25 % and
     `effective_cache_size` 70 % of the new RAM, nosync off) and Postgres restarted once **as a
     replica**. The primary is not switched back.
  Stopped before the resize: the tag is removed and Patroni restarted (a normal replica). Stopped
  after it: re-run the same command for that node. A rendered `patroni.yml` that would change more
  than the memory lines (repo or inventory drifted from the last deploy) stops the run; read
  the diff it printed, then `-e resize_allow_config_diff=true`. Such changes (e.g. `pg_hba` lines
  for new inventory hosts: media-4/5 on 2026-11-24) apply on the Patroni reload; Postgres restarts
  only when `shared_buffers` changed. V-P15, V-P16.
- **Adding media nodes** (rtpengine off the edges; the edges' CPU is mostly rtpengine). Kamailio
  then has two rtpengine sets: set 0 = the edges (where calls in progress live), set 1 = the media
  nodes, and a live switch decides which set NEW calls use. In this order:
  1. Create the VMs (public IP, Debian 13; cloud firewall SSH + UDP 30000-40000) and fill in the
     `[media]` group in `inventory/production.ini` (same variables as the edges).
  2. `--limit media`: rtpengine + firewall on the new nodes. Check `rtpengine --codecs` and
     `systemctl status rtpengine-daemon` there.
  3. `ansible-playbook firewall.yml --ask-vault-pass --limit 'pbx:app:db:mon:edge'`: only the
     host firewalls change (the media IPs join `@cluster`), nothing restarts. **Before step 4**, or
     the pbx nodes drop the media nodes' RTP. (Not `site.yml`: it would also deploy the pbx roles.)
     If existing media nodes are included, their reload now puts rtpengine's kernel-forwarding rules
     back (`rtpengine --nftables-start`); before 2026-11-23 it silently deleted them (`flush
     ruleset`) and their media ran in userspace until rtpengine restarted. Check afterwards:
     `nft list ruleset | grep -c 'jump rtpengine'` should be 2 on every media node.
  4. `--limit edge`: Kamailio with both sets, switch OFF, restarted one edge at a time (TLS and
     browser phones reconnect and re-register; calls in progress keep their media).
  5. **First** check that every set-1 node is up on both edges: `kamcmd rtpengine.show all` must
     show `disabled: 0` for each media node (otherwise new calls get 503 "Media Unavailable": on
     2026-11-15 ~180 failed in the minute after edge-1's restart, and media-2 stayed `disabled`
     until its cloud firewall allowed UDP 2223 from the edges). Then switch on, on both edges
     within a second: `kamcmd cfg.set_now_int pbx media_rtp 1` (check: `kamcmd cfg.get pbx
     media_rtp`). Back: the same with `0`. New calls only; calls in progress stay where they are.
  6. Watch ~40 min: the edges' rtpengine sessions drain to 0 (`rtpengine-ctl list numsessions`),
     media-node CPU, `/var/log/pbx/call-audio.jsonl` on the media nodes, SIP p95.
  7. Then set `rtpengine_media_new_calls: 1` in group_vars (what a Kamailio restart starts with;
     done 2026-11-15). It takes effect at the next edge deploy, which is a Kamailio restart; until
     then the live value holds. The edges' rtpengine stays as the fallback (switch back to 0).

- **Adding a node to a live media group** (2026-11-25, media-6): never just append it to set 1.
  Kamailio hashes each call's Call-ID over its set's member list and keeps the chosen node only in
  memory, so an edge restarted with a longer set 1 sends most calls in progress to an rtpengine that
  doesn't have them (their next 30 s refresh, hold or BYE: silence, 488/500). Instead the new node
  starts a NEW set, a new generation of the media group, and new calls move to it with the live
  switch; calls tagged `;rs=1` keep hashing over the unchanged set 1 until they end. Per-host
  inventory var `rtp_sets` (unset = `1`; members stay in inventory order):
  ```ini
  media-1 ... rtp_sets=1,2        # every existing node: in the old set AND the new one
  ...
  media-5 ... rtp_sets=1,2
  media-6 ... rtp_sets=2          # the new node: new set only
  ```
  Sets from `rtpengine_weights_from_set` (group_vars, 2) on are weighted by each host's
  `rtp_weight` (unset = 1; give a node with twice the vCPUs twice the weight), so a node's share of
  new calls follows its size; set 1 stays unweighted as deployed. A weight change is a member
  change: new set. (Set 2, 2026-11-25: all seven nodes 8 vCPU, every weight 1.)
  Steps 2 and 3 above (`--limit media-6`, then `firewall.yml`), then:
  1. Diff only, per edge: `ansible-playbook kamailio-config.yml --ask-vault-pass --limit edge-1`
     (renders `kamailio.cfg.new`, runs `kamailio -c`, prints the diff). It must ADD a `2 == ...`
     rtpengine_sock line and leave the `1 == ...` line byte-identical. If set 1 changes, stop.
  2. Restart one edge at a time: the same with `-e apply=true` (TLS/browser phones reconnect,
     calls in progress keep their media), then check `grep "open files" /proc/$(pgrep -o -u
     kamailio kamailio)/limits` and the TLS phones re-registering before the other edge. Keep
     `rtpengine_media_new_calls: 1` for now: a call put on set 2 by a restarted edge while the
     other edge still has no set 2 would lose its in-dialog handling there.
  3. Both edges restarted: `kamcmd rtpengine.show all` on BOTH must list set 2 with `disabled: 0`
     for every node (especially the new one), then on both edges within a second:
     `kamcmd cfg.set_now_int pbx media_rtp 2` (back: `1`). New calls only.
  4. Set `rtpengine_media_new_calls: 2` in group_vars (the value a later restart starts with).
  5. Set 1 can be retired after its last call ended (calls last up to ~35 min, +30 min hold: wait
     2 h, `rtpengine-ctl list numsessions` is no proof since the nodes are shared): drop `1,` from
     every `rtp_sets` at the next edge deploy. The next added node then starts set 3 (`2,3` / `3`).
  V-T25.
- **Draining one media node** (e.g. before resizing it): `kamcmd rtpengine.enable udp:<ip>:2223 0`
  on BOTH edges. New calls skip it; with `rtpengine_allow_op` (since 2026-11-24, needs the edges
  restarted with it) its calls in progress keep using it until they end. Wait until its sessions
  reach 0 (rtpengine journal "Closing call" lines stop / Prometheus `rtpengine` sessions), then
  work on it; back in: the same with `1`. Before `allow_op` was live, this command broke every call
  on the node at its next re-INVITE (2026-11-24 09:52, V-T24). Until the edges run the
  2026-11-28 config (Record-Route `;vb`), disabling OR re-enabling a node moves phone legs of calls
  in progress (on that node and on the others) at their next refresh (silent leg): no drains before.
- **rtpengine config changes** (since 2026-11-27): the rtpengine role no longer restarts rtpengine
  (a site.yml run used to restart every media node at once). It writes the config and
  `/var/lib/pbx-rtpengine-restart-pending`; then, off-peak, `infra/ansible/scripts/media-rollout.sh`
  drains, restarts and re-enables the pending nodes one at a time (never more than one out; a node
  that doesn't drain within `MAX_WAIT_MIN` is enabled again unchanged). `DRY_RUN=1` shows the plan.
  `-e rtpengine_restart_now=true` restores the immediate restart for a node that carries no calls.
- **Resizing an edge** (2026-11-28; edges are 1 vCPU / 2 GB and peak at their limit in Clanode).
  A resize powers the VM off for minutes and there is no floating IP. So each entry point is moved
  to the other edge first, and the edge is resized once nothing new arrives. Nothing restarts
  except the drained edge itself. Who uses which edge:
  - **Phones** (UDP and TLS): the Group tab's "SIP SRV Records" form has one row per service
    (`_sip._udp` port 5060, `_sips._tcp` port 5061), each with an IP. The site publishes each SRV
    pointing at a hostname whose A record is that IP: `sip1` while both rows share an IP; with
    different IPs, `_sip._udp` → `sip1` and `_sips._tcp` → `sip2` (seen 2026-11-29). Both rows held
    edge-2 from 11-23 (all ~2,450 TLS phones). Change the row's IP, never a hostname.
  - **Website, API, browser softphone WSS:** the domain's A record, also on the Group tab
    (edge-1; edge-1 is also `acme_edge` for cert renewal).
  - **Carrier:** the DID provider's trunk group, both edges at priority 1. Two delivery paths: the
    public one (130.245.136.142) goes to the chosen trunk's host and follows `edge-drain.yml`'s
    priority change; the private one (10.0.2.214, since 11-24) ALWAYS lands on edge-2's private IP
    (10.0.0.42), even for INVITEs addressed to edge-1 (checked 2026-11-29: ~75-90 new calls/min).
    So edge-2 can't be drained of carrier calls from our side: a resize costs its calls in progress
    plus ~2 min of private-path inbound calls, unless the course staff point that path elsewhere.
  - **Asterisk** (staff rings, vendor legs): trunk `edge-a` first, then `edge-b`.
  - **Calls in progress:** in-dialog requests follow the Record-Route of the edge that set the
    call up.
  - **Media** is on the media nodes, not the edges. The edges' rtpengine is set 0 and unused
    since 11-15.

  Off-peak (lowest ~03-10 UTC). Work from mon-1, which reaches every node over the private network.
  Reach mon-1 through the edge that stays up (`ssh -J root@<other edge public IP> root@10.0.1.81`):
  the inventory's ProxyJump and `remote.sh` go through edge-1.
  1. Pre-checks. The other edge has the same `kamcmd cfg.get pbx media_rtp` and the same
     `usrloc:location_contacts` (DMQ in sync), all pbx nodes `AP` in `kamcmd dispatcher.list`, and
     its open-files limit is 65536.
  2. On the Group tab, point what this edge serves at the other edge. Wait ≥ 20 min (TTL 600 s).
     edge-1: "Server IP Address" (the domain's A record) → 130.245.136.155. edge-2: the SRV rows →
     130.245.136.131, the UDP row first, then the TLS row. UDP phones follow DNS at their next
     registration (2026-11-29: edge-2's REGISTERs fell from ~365/s to ~45/s within ~10 min of the
     UDP row change). TLS phones only move when they open a new connection: some reconnect on their
     own, the rest when it breaks. Kick those with one clean Kamailio restart on the edge being
     drained, after the TLS row changed (`systemctl restart kamailio`: a restart on 11-23
     reconnected all ~820 within 4 min; a freeze strands them). That restart is the one step that
     costs calls (those with a TLS phone on this edge), so do it at the quietest time.
  3. `ansible-playbook edge-drain.yml --ask-vault-pass -e drain=edge-1 -e check_only=true`, then
     the same without `check_only`. On every pbx node the edge's trunk and vendor endpoints send to
     the other edge (live `res_pjsip` reload). The carrier trunk of the drained edge gets priority
     2. Don't run `site.yml --limit pbx` while an edge is drained: it renders pjsip without the
     drain.
  4. Watch the drained edge: `remote.sh <edge> sh loadtest/diag/edge-drain-watch.sh 70 30`.
     `invite` should drop to ~0 within a minute, and `register` to ~0 once the phones have moved.
     `bye`/`ack` are calls in progress; they last up to ~35 min, plus up to 30 min on hold.
     Resize when they are ~0, or accept that the last few lose their hangup/hold. What remains is
     DMQ and OPTIONS.
  5. Clanode → Resize (8G = 4 vCPU / 8 GB / 64 GB disk; the root partition grows itself,
     `x-systemd.growfs`). Wait for Running.
  6. After the boot, check: `nproc`; the private IP is unchanged; SSH to the public IP works;
     `kamailio`, `haproxy`, `pbx-dbproxy` and `nftables` are active; the open-files limit;
     `usrloc:location_contacts` caught up with the other edge (DMQ sync on start);
     `kamcmd dispatcher.list`; `kamcmd rtpengine.show all` (every media node `disabled: 0`).
     A Kamailio restart is free now, while the edge is drained: e.g. `kamailio-config.yml
     --limit <edge> -e apply=true` for a pending config (media set 3, `private_hops`).
  7. Back: `edge-drain.yml -e drain=none` (trunks and carrier priorities back as they were), then
     move the Group-tab record back if wanted.
  edge-2 is the hard one, because it holds every phone (step 2 moves all of them). Use a separate
  window, and watch the course's registration failures while UDP phones still send to edge-2.
  Leave the phones on the edge they moved to afterwards: moving them back costs another TLS kick.
  State 2026-11-29: edge-1 resized (4 vCPU) and holds every phone (both SRV rows) and the website;
  edge-2 (1 vCPU) only carries the carrier's private path, at ~10 % CPU. Its resize was skipped
  (see Carrier above); with edge-1 down, every phone would fail over to the small edge-2.
