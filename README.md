# pbx-service: a hosted virtual PBX

A multi-tenant cloud phone system for small businesses (CSE 356 course project). A business signs
up on our website, pays by card, buys numbers, configures call handling, and makes and takes calls
from SIP desk phones and a browser softphone. It runs on 56 VMs (2 edges, 18 pbx, 30 media, 2 app,
3 db, 1 monitoring), keeps working under the course's simulated customer load (peak 6,466
simultaneous calls), and survives the loss of any one VM.

Production: `group-4.cse356.compas.cs.stonybrook.edu` serves the website and API (HTTPS), the
softphone (WSS), and SIP over UDP and TLS through the `_sip._udp` / `_sips._tcp` SRV records.

1. [Project overview](#1-project-overview)
2. [Running the system](#2-running-the-system)
3. [Scaling and load handling](#3-scaling-and-load-handling)
4. [Design decisions](#4-design-decisions)
5. [Developer guide](#5-developer-guide)
6. [Team process and contributions](#6-team-process-and-contributions)

Topic documents are in [`docs/`](docs/) (index in §5.2). [CLAUDE.md](CLAUDE.md) is the full spec
and architecture reference.

---

## 1. Project overview

Phones and browsers send SIP to two public **edge** VMs (Kamailio) and audio to public **media**
VMs, which relay and transcode it (rtpengine). Calls go to private **pbx** VMs, where Asterisk
handles the media work and a Node app decides what each call does. The API and website run on
private **app** VMs and write configuration to Postgres. The call path reads that configuration from
an in-memory cache, so calls don't wait on the database.

### Features

- **Accounts and billing:** signup with business name, time zone, admin login and card; a weekly
  plan; add-ons (extra extensions, international calling, recording); weekly invoices with
  retries; outgoing calls blocked while past due.
- **Numbers:** search, buy, route and release local and toll-free numbers from the course's DID
  provider.
- **Call handling:**
  - extensions where every registered phone, the softphone and listed external numbers ring at
    once (first answer wins), with forwarding on always / busy / no answer;
  - IVR menus, ring groups (simultaneous or in order), business hours in the account's time zone;
  - voicemail (web inbox and `*98`), caller blocklist, hold, blind and attended transfer;
  - outgoing calls through the US and international PSTN vendors; call recording.
- **Any codec pair works:** each phone may support only one of PCMU, PCMA, G.729, G.723.1 or Opus.
- **Call records:** one CDR per leg, rated by longest prefix in 30/6-second increments, searchable.

### Components

| Component | Technology | Runs on | Job |
|---|---|---|---|
| SIP proxy, registrar | Kamailio 6.0 | edge-1, edge-2 (public) | Registers phones and browsers, authenticates them, routes every SIP request, picks a pbx node |
| Media relay | rtpengine 26.0 | media-1..30 (public) | Relays all audio; transcodes; terminates WebRTC (ICE, DTLS-SRTP) and SRTP-SDES |
| TLS front end | HAProxy 3.0 | edge-1, edge-2 | HTTPS for the website and API, WSS for the softphone |
| Media server | Asterisk 22 | pbx-1..18 (private) | Bridges, prompts, music on hold, recording, DTMF. No call logic in its dialplan |
| Call control | Node/TypeScript ARI app (`services/ari-app`) | pbx-1..18 | IVR, ringing, forwarding, voicemail, transfers, CDRs and rating |
| API | Node/TypeScript, Fastify (`services/api`) | app-1, app-2 | Accounts, numbers, configuration, billing, CDR search, audio files. OpenAPI 3.1 at `/openapi.json` |
| Website, softphone | React, Vite, SIP.js (`services/web`) | app-1, app-2 (nginx) | Dashboard and browser phone |
| Database | Postgres 16, Patroni, etcd | db-1..3 | All persistent data, including Kamailio's `subscriber` table |
| Object store | Garage (S3 API), 3 copies | db-1..3 | Greetings, voicemail, recordings |
| Local DB/S3 proxy | HAProxy (`pbx-dbproxy`) | every node that uses the DB | `127.0.0.1:5432` always reaches the current Patroni primary |
| Monitoring | Prometheus, Alertmanager, Grafana, test-call probes | mon-1 | Metrics, alerts, synthetic calls |

### How the pieces interact

```
     desk phones (UDP / TLS)      browsers (HTTPS + WSS)            course services
               |                         |                  DID provider    payment gateway
               | SIP                     |                  (carrier SIP)   (Stripe clone)
               v                         v                        |               ^
  +----------------------- edge-1 / edge-2 (public IPs) -------+  |               |
  |  Kamailio (registrar, routing)  <--DMQ-->  peer edge        |<-+               |
  |  HAProxy :443 (HTTPS -> API / web, WSS -> Kamailio)         |                  |
  +-------|------------------|----------------------------|-----+                  |
          | SIP (dispatcher, | rtpengine commands         | HTTP                   |
          |  round-robin)    v                            |                        |
          |   +-----------------------------------+       |                        |
          |   | media-1..30 (public IPs)          |       |                        |
          |   | rtpengine: audio from phones,     |       |                        |
          |   | browsers, carrier, vendors;       |       |                        |
          |   | transcoding, WebRTC, SRTP         |       |                        |
          |   +-----------------------------------+       |                        |
          |                  | RTP, PCMU only             v                        |
  +-------v------------------v-----------+        +-------------------+            |
  | pbx-1..18: Asterisk + ARI app        |        | app-1 / app-2:    |------------+
  | (call logic, voicemail, recording,   |        | API + website     |--> DID provider API
  |  CDR spool, outgoing vendor legs)    |        | billing scheduler |    (buy numbers)
  +-------|------------------------------+        +---------|---------+
          | SQL + S3 via local proxy                        | SQL + S3 via local proxy
  +-------v-------------------------------------------------v-------------+
  | db-1..3: Postgres + Patroni + etcd, Garage object store (3 copies)    |
  +-----------------------------------------------------------------------+
  outgoing: ARI app -> Asterisk -> Kamailio (edge) -> US or international PSTN vendor (digest auth)
```

- **Incoming call:** the DID provider sends an INVITE to an edge. Kamailio looks up the number's
  account, and rtpengine (on a media node) rewrites the SDP so the Asterisk side is PCMU. The
  dispatcher picks a pbx node round-robin. The ARI app sends 180 Ringing at once, then follows the
  number's destination (IVR, ring group, extension, ...).
- **Ringing an extension:** the ARI app sends one INVITE per extension to Kamailio, which forks it
  to every registered device, each with its own media leg in rtpengine. External numbers on the
  extension get their own vendor leg. The first answer wins.
- **Outgoing call:** Kamailio checks the phone's digest credentials and passes the call to the
  account's pbx node. The ARI app checks past-due status, international permission and caller ID,
  then dials the right vendor through an edge.
- **Configuration change:** the API writes Postgres. A trigger sends `NOTIFY pbx_config`, and every
  ARI app drops that account's cached configuration.
- **Audio files:** the ARI app records to local disk and uploads to the object store. The API
  streams files to browsers (`GET /media/:id/audio`). The store is never public.

---

## 2. Running the system

### 2.1 Required dependencies

| For | Needs |
|---|---|
| Local API, website, tests | Node 24 (`.nvmrc`), npm, Docker + compose, [dbmate](https://github.com/amacneil/dbmate), ffmpeg |
| Telephony config checks | Linux or WSL (`telephony/tests/check-configs.sh` fetches the Kamailio 6.0 binaries itself) |
| Cloud deploy | Linux or WSL with Ansible (`infra/ansible/requirements.yml`), the vault password, an SSH key the VMs accept |
| Load tests | SIPp with pcap support (`sip-tester`) |

Ansible installs everything on the VMs (Debian 13): versions are pinned in
`infra/ansible/group_vars/all/main.yml`.

### 2.2 Environment variables and configuration files

| File | What it holds |
|---|---|
| `.env` (from `.env.example`) | Local settings, each variable commented. `DID_PROVIDER_MODE=fake` gives fictional numbers without the course DID provider. |
| `infra/ansible/inventory/production.ini` | VM addresses per group (`edge`, `pbx`, `media`, `app`, `db`, `mon`). Private VMs are reached through edge-1 (ProxyJump). |
| `infra/ansible/group_vars/all/main.yml` | Domain, ports, versions, course-service hosts, capacity limits. |
| `infra/ansible/group_vars/all/vault.yml` | Every secret (DB, ARI, JWT, S3, DID provider, vendor and Stripe keys), Ansible Vault encrypted. Create it with `scripts/new-vault.sh`; the repo is public, so never commit it unencrypted. |

On the VMs, Ansible renders each service's env file and config from these.

### 2.3 Build and deployment

**Local** (API + website; no telephony):

```bash
cp .env.example .env
npm install
npm run dev:up              # start Postgres + Garage (docker)
npm run db:migrate          # app schema (dbmate)
npm run db:kamailio         # Kamailio's subscriber/location tables
npm run dev:s3              # create the Garage bucket + key
npm run build -w @pbx/shared
npm run dev -w @pbx/api     # API on :3000
npm run dev -w @pbx/web     # website (Vite), /api proxied to :3000
```

The whole telephony stack on one VM, for call-flow work: `infra/ansible/phase1-allinone.yml`
([docs/local-vm.md](docs/local-vm.md)).

**Cloud.** First deployment (VMs, DNS, TLS certificate, course-service accounts, DID trunks):
[docs/cloud-deploy.md](docs/cloud-deploy.md). After that, from `infra/ansible/`:

```bash
ansible-playbook site.yml --ask-vault-pass --limit db    # data tier first; check with `patronictl list`
ansible-playbook site.yml --ask-vault-pass               # everything (idempotent)
ansible-playbook site.yml --ask-vault-pass --limit app   # only API + website
```

- Ansible deploys **your local checkout**: check out the commit you mean to ship. It builds the
  Node services on each host (`npm ci && npm run build`) and runs the DB migrations once.
- app, pbx and edge nodes are updated one at a time and must pass their health check before the
  next. pbx nodes are drained first (no new calls, wait for 0 calls) when a restart is needed.
- After adding or replacing a VM, run the whole playbook: dispatcher lists, firewalls and HAProxy
  backends are generated from the inventory.

Adding/resizing nodes, media groups and edge drains: [docs/runbooks/operations.md](docs/runbooks/operations.md).

### 2.4 Start, stop and test

**Start / stop.** Locally: the `npm run dev` commands above; `npm run dev:down` stops the
containers. In the cloud every service is a systemd unit (`systemctl start|stop|status <unit>`),
enabled at boot:

| Node | Units |
|---|---|
| edge | `kamailio`, `haproxy`, `rtpengine-daemon` (fallback media) |
| media | `rtpengine-daemon` |
| pbx | `asterisk`, `pbx-ari-app` |
| app | `pbx-api`, `nginx` |
| db | `patroni` (Postgres), `etcd`, `garage` |
| every DB client | `pbx-dbproxy` |

Stopping Asterisk or `pbx-ari-app` drops that node's calls: use the drained rollout above instead.

**Test.**

```bash
npm test                 # unit tests + call-flow spec suite (fake Asterisk, PGlite with the real migrations)
npm run typecheck
npm run test:configs     # render every telephony template; `kamailio -c`, `haproxy -c` (Linux/WSL)
```

On the deployed system mon-1 runs a synthetic call through each edge every minute and an audio
test for every codec every 15 minutes, and alerts on failure. Manual SIPp scenarios:
[loadtest/sipp/README.md](loadtest/sipp/README.md); test coverage per spec item:
[docs/telephony-tests.md](docs/telephony-tests.md).

### 2.5 Assumptions about cloud resources and services

- Clanode (course Linode clone) VMs with Debian 13, a private network, and public IPs by 1:1 NAT
  (the VM binds its private IP and advertises the public one). Public IPs only on edge and media
  nodes. No floating IPs or load balancers.
- We started with 10 VMs of 1 vCPU / 2 GB and grew by measured need (§3): pbx and media nodes are
  now mostly 8 vCPU / 16 GB, edge-1 4 vCPU. Sizes per node: `infra/ansible/inventory/production.ini`.
- The cloud firewall opens ports to every source, so source filtering is done on the hosts
  (nftables) and in Kamailio.
- Course services: DID provider (DIDWW v3 API), US and international PSTN vendors (SIP + digest
  auth), payment gateway (Stripe clone, no webhooks), bank with prepaid vendor balances (a vendor
  at $0 stops working).
- The group domain's A record and SRV records (`_sip._udp`, `_sips._tcp`) are set on the course
  Group tab, with one target per SRV record, so phones reach one edge; the DID provider's trunk
  group lists both edges. One Let's Encrypt certificate covers HTTPS, WSS and SIP TLS.
- Production size (2026-12-07): 2 edge, 30 media, 18 pbx, 2 app, 3 db, 1 mon.

Every assumption, with how it was checked: [docs/verify-backlog.md](docs/verify-backlog.md).

---

## 3. Scaling and load handling

**Summary.** We launched on 10 small VMs. The course's traffic grew to a peak of 6,466
simultaneous calls (2026-12-04), and we now run 2 edges, 18 pbx nodes and 30 media nodes. Each step
up came from a measured limit, in this order:
- **Media CPU** (transcoding) was the first and largest limit. rtpengine moved off the edges onto
  dedicated media nodes that we add live (#1).
- **pbx call capacity**, then **uneven spread across pbx nodes** (#2, #3).
- **SIP latency** was mostly network packet loss times retransmit timers, not slow servers (#4).
- **Shared storage** (Postgres, object store) caused our worst outages. The fix was keeping the call
  path from waiting on it and bounding every retry loop (#5).

### 3.1 What grows with load

The course grades completed calls per minute; failed, silent or misrouted legs and failed
registrations; p95 SIP response time; p95 post-dial delay; API latency; outages.

| Resource | Grows with | Where |
|---|---|---|
| SIP signaling | devices × re-registration rate, plus calls/s × devices per extension | Kamailio (2 edges) |
| Media | concurrent legs × transcoding cost of each codec pair | rtpengine (media nodes) |
| Call control | concurrent calls, calls/s | Asterisk + one Node process per pbx node |
| Database | calls/s (CDRs) + API requests/s + billing | one Patroni primary |
| Object store | recorded and voicemail minutes | Garage on the db nodes |

### 3.2 How we find a bottleneck

The course's live traffic is our load test. For a failure spike, the first question is **does the
failure share follow our load?**
- **It rises while a resource of ours is pinned** (CPU, a call cap, a disk): that is capacity.
- **It rises while our load is flat or falling:** that is a per-call cause, and adding VMs won't
  help. Example (2026-11-17): silent legs tripled at 15:30 while media CPU fell from ~73 % to
  ~55 %. The cause was course phones answering after our 5 s no-answer timer (PR #104).

Tools: `loadtest/diag/` (`load-shape.py`: failure share against calls and the busiest CPU per
15 min; `sip-codes.py`; `invite-delay.py`), Prometheus on mon-1, 24 h of decrypted SIP history on
each edge, and rtpengine's per-leg packet counts. Every investigation has a write-up with its data
in [docs/incidents/](docs/incidents/).

### 3.3 Bottlenecks and what we changed

**1. Media CPU: transcoding grows with calls, so media scales out by adding nodes.**
- *Evidence:* media CPU at each peak, while every other tier had headroom:

  | Peak | Calls | Media nodes | CPU |
  |---|---|---|---|
  | 11-30 | ~4,050 | 10 | 77–95 % |
  | 12-01 | ~4,600 | 13 | ~82 % |
  | 12-04 | 6,466 | 22 | 67–88 % |

- *Change:* rtpengine moved from the edges to its own VMs (8 vCPU each, kernel forwarding for
  calls that don't transcode). New nodes join as a new rtpengine *set*, and the edges switch new
  calls to it live (`kamcmd cfg.set_now_int pbx media_rtp N`). Each call keeps its set in its
  Record-Route, so calls in progress never move.
- *Why it helped:* the cost is per call, so capacity grows linearly with nodes. Adding nodes needs
  no restart and drops no calls. We added nodes whenever peak CPU passed ~80 %, so that losing one
  node wouldn't overload the rest.
- *Trade-off:* a media node that dies drops its calls' audio (no session replication).

**2. pbx call capacity: cap calls by measured CPU, and refuse quickly.**
- *Evidence:*
  - **2026-11-15:** Asterisk's load-average limit refused hundreds of calls an hour while CPU was
    half idle.
  - **2026-11-23 (Monday peak):** all three pbx nodes sat at their call cap (160/100/160) from
    12:15 UTC, giving ~150 failed calls/min with 503. CDR legs/hour were 6.7× Sunday's, with normal
    call durations: real load, not leaked channels.
  - Each 503 also marked the whole node inactive for 5–10 s, wasting the slots that freed up.
- *Change:* the cap is calls per vCPU (`maxcalls` = 80 × vCPUs, from ~1 % CPU per call), with no
  load-average limit. A 503 moves only that call to the next node; only a timeout marks a node
  down. Nodes are added live (pbx-4/5 during that peak; now 18 × 8 vCPU).
- *Why it helped:* the cap matches what the CPU can carry. A full node now sends calls elsewhere
  instead of failing them.

**3. Balance across pbx nodes: affinity cost more than it saved.**
- *Evidence:* the dispatcher hashed on the account, so all of an account's calls share one
  Asterisk (needed for attended transfer). At the 12-07 peak, busy accounts held pbx-4 at its
  cap while pbx-13 carried 165 calls.
- *Change:* round-robin (`kamcmd cfg.set_now_int pbx ds_alg 4`, live). An attended transfer whose
  two calls are on different nodes is joined by sending the INVITE with `Replaces` to each pbx node
  until one doesn't answer 481.
- *Why it helped:* every node carried 355–458 calls, and p95 post-dial delay went from 430 to
  260 ms.
- *Trade-off:* the cross-node search uses one SIP branch per node, and Kamailio's default limit of
  12 branches declines ~5 % of attended transfers on an 18-node cluster. The fix (31 branches)
  waits for the next edge restart.

**4. SIP response time: lost packets × retransmit timers, then blocking work before the reply.**
- *Evidence:*
  - In the course's histogram (11-15), 2,644 of 38,628 SIP transactions took 500–750 ms, but only
    6 took 300–500 ms. That is a UDP request resent after SIP's 500 ms timer.
  - In 11 h of edge capture, we answered REGISTER in 4.5 ms at p99. But 4.3 % of our replies to
    the course's phone simulator never arrived, against 0.1–0.7 % to other course hosts through
    the same socket.
  - Private hops lose ~0.5 % too: one lost rtpengine command held a 200 OK for its full 1 s
    timeout.
  - At the 11-30 peak, replies Kamailio sends alone stayed ~1 ms at p99. Replies that wait on a
    lookup or an rtpengine command first were 4–6× slower (INVITE 100 Trying p99 47 ms vs 9 ms
    off-peak).
- *Change:*
  - Hops we own retry after 100 ms: Kamailio to Asterisk and the peer edge, Asterisk's T1, and
    rtpengine commands. They used to wait 0.5–1 s.
  - Every INVITE gets a stateless 100 Trying before any lookup, and a BYE is relayed before its
    rtpengine delete.
- *Why it helped:* a loss on a private hop costs ~0.1 s instead of 0.5–1 s. The graded first
  response no longer waits on another server.
- *Open:* REGISTER p95 stays ~600 ms while that course host keeps losing replies. Reported to
  the course staff. [Write-up](docs/incidents/2026-11-15-latency-tail.md).

**5. Shared storage: a slow dependency must not stop the call path or every replica.**
- *Evidence:*
  - **11-25:** platform disk stalls on db-1 (the primary) made COMMITs take 20–84 s. Both API nodes
    failed `/ready`, because it checked the DB, so HAProxy had no API server left. ARI apps waited
    on the slow DB to reload account settings, with no time limit, and every pbx node answered
    408 at once.
  - **11-26:** the object store's disks filled. Every pbx node retried every recording, and the
    uploader started a new sweep while old ones still ran. Garage's memory grew until db-2/db-3
    thrashed, etcd lost quorum, and Patroni demoted the primary: **no database for 13 minutes**.
  - **12-03:** Garage, capped too low to cache its metadata, lost quorum again, and the upload
    backlog reached 15k.
- *Change:*
  - The API's health check skips shared dependencies (`/ready?deps=0`).
  - A call waits at most 500 ms for a settings reload, then uses the cached copy.
  - Patroni `failsafe_mode`: an etcd outage no longer demotes a primary that reaches every member.
  - Uploader: one sweep at a time, at most 4 uploads per node, voicemail first.
  - Garage: bigger Volumes, memory caps sized to its metadata, 7-day recording retention.
- *Why it helped:* a slow dependency now delays recordings and CDRs instead of failing calls or
  the whole API. Unbounded retries had turned a full disk into a database outage.
- [db-commit-stalls](docs/incidents/2026-11-25-db-commit-stalls.md),
  [db-double-failover](docs/incidents/2026-11-26-db-double-failover.md).

Silent legs found under load (codec changes mid-call, SRTP suite numbering, G.723 answers,
fragmented INVITEs) were per-call SIP/SDP bugs, not capacity. Each is in
[docs/incidents/](docs/incidents/).

### 3.4 Bottlenecks removed before launch (request-path analysis)

We traced each request type through the design, counting DB round trips, blocking workers and
work that grows with load. Tests pin each fix (`services/ari-app/test/`, rendered-config checks).

| Bottleneck | Change | Why it helps |
|---|---|---|
| Every REGISTER wrote to the DB primary while a Kamailio worker blocked | Registrations in Kamailio memory, replicated between edges (DMQ); auth reads from replicas | REGISTER never touches the primary, and a primary failover doesn't stop SIP |
| DB queries before answering a call; 3 row writes per call | 180 Ringing first; settings from a per-node cache; CDRs spooled locally and inserted in batches after hangup | No DB round trip in call setup; a DB outage delays CDRs but loses none |
| Every ARI event offered to every active call (cost grew with calls²) | Events indexed by channel | O(1) work per event |

### 3.5 How the parts affect each other

- **Media vs. signaling:** they shared each edge's CPU until rtpengine moved to media nodes. Now a
  transcoding spike can't slow SIP replies. Kamailio still waits on rtpengine commands (#4), so
  media CPU still shows up in INVITE latency.
- **Calls vs. database:** CDR inserts, the API and billing all write to one primary. The call path
  reads its cache and writes only after hangup, so a slow primary delays CDRs (and search results),
  not calls.
- **Object store vs. database:** Garage shares the db nodes' disks and memory. #5 showed a storage
  problem becoming a database outage through etcd.
- **CDR writes vs. search:** `cdrs` is insert-only, with indexes for partial-number search. The
  batch interval trades how soon a call shows up in search against transactions on the primary.
- **Billing vs. calls:** calls are rated at hangup from an in-memory rate deck, so billing only sums
  rows. The weekly scheduler runs in every API process, and `FOR UPDATE SKIP LOCKED` splits the work
  with no leader and no double charges.
- **Affinity vs. balance:** account hashing kept transfers simple but overloaded single nodes (#3).

### 3.6 Trade-offs and open limits

- **A failed media node or edge drops the audio of its calls in progress.** There is no rtpengine
  session replication or floating IP. New calls go to the other nodes.
- **Phones reach one edge.** The domain's SRV records have one target each, so moving phones
  needs a DNS change. Carrier calls fail over through the trunk group.
- **Registrations live only in memory.** Edges are always restarted one at a time.
- **All writes go to one Postgres primary, and Garage shares its VMs.** Next steps: move Garage to
  its own VMs, partition `cdrs`, and serve search from replicas.
- **The kill-a-VM-under-load chaos drills (CLAUDE.md §16) have not been run.**

---

## 4. Design decisions

| Area | Decision | Reason |
|---|---|---|
| Stack | Kamailio + rtpengine + Asterisk with call logic in a Node ARI app; Ansible, no Kubernetes | Each tool does what it is built for. Call logic in TypeScript is testable without telephony hardware. For ~56 VMs in six fixed roles, Ansible is simpler than an orchestrator |
| Registrar | Kamailio, not Asterisk. Registrations in memory, replicated with DMQ, with a Path header naming the edge that holds the phone's connection | Any pbx node reaches any phone by sending to Kamailio. Registrations stay off the database |
| Media and codecs | rtpengine anchors every call. The Asterisk side is always PCMU; phones, carriers and vendors are offered all five codecs; browsers get PCMU | Asterisk needs decoded audio for prompts, recording and voicemail, and lacks free G.723.1/Opus support. Transcoding happens in one scalable place, and browser legs never transcode |
| WebRTC and TLS phones | rtpengine terminates DTLS-SRTP and SRTP-SDES; Kamailio serves TLS on 5061 with the same Let's Encrypt certificate as HAProxy | Asterisk nodes stay private, with no TURN server or public IPs |
| Load balancing | SIP: Kamailio dispatcher, round-robin over the pbx nodes, failover on 503/timeout; an attended transfer across nodes is joined with `Replaces`. Media: rtpengine sets hashed on Call-ID, new nodes added as a new set. HTTP: HAProxy on each edge, health check on `/ready?deps=0`, retry on another node. Carrier: trunk group with both edges | Even load per node (hashing on the account overloaded single nodes, §3.3 #3). Nodes join and drain without moving calls in progress. Rolling deploys cause no failed requests |
| Concurrency | One Node process per pbx node, in-memory call state, indexed event bus. If the app is down, Asterisk answers 503 and Kamailio tries the next node | Single-threaded state per call is simple; a crash loses only that node's calls in progress |
| Caching | Per-node account snapshot, invalidated by Postgres `NOTIFY`, 30 s maximum age, refreshed in the background for active accounts. DID → account cache in Kamailio. DID provider lists cached in the API | No database round trip on call setup (§3.4) |
| Queuing | CDRs: local spool, then batched idempotent inserts. Recordings and voicemail: local spool, then upload to the object store | A database or object-store outage delays writes but loses nothing |
| Data storage | Postgres + Patroni + etcd on 3 nodes; each client reaches the primary through a local HAProxy on `127.0.0.1`. Garage with 3 copies on the same nodes | Node's and Kamailio's Postgres drivers handle multi-host failover poorly; a local proxy adds no single point of failure |
| CDRs, rating, billing | One insert-only row per leg, rated at hangup by longest prefix with 30/6 increments. Every external leg (forward, simultaneous ring, transfer) is its own charged CDR. Prices have database `CHECK` ceilings | Matches the spec's per-leg CDR fields. The ceilings make an overcharge impossible even after a bad config change |
| Billing periods | Weekly periods from the signup day in the account's time zone. One table for every recurring item, with the price locked at purchase | One renewal loop for every item kind; no rounding drift |
| Payments | Cards saved with a SetupIntent through Stripe.js, so card numbers never reach us. Off-session charges with one Idempotency-Key per attempt. Retries at 5 min, 15 min, 1 h, 3 h, then every 6 h; past due 24 h after the period ends | The gateway has no webhooks, so we read the result directly. Keys make retries safe |
| Purchases | Number and add-on purchases are idempotent (`Idempotency-Key`) and resumable (order → trunk → charge → row) | A client retrying after a lost response can't buy or pay twice |
| Fault tolerance | Every role on 2+ VMs (database on 3); rolling deploys behind health checks; clients reconnect across a failover; systemd restarts every service | The spec requires surviving the loss of any one VM |
| API | REST, OpenAPI 3.1 at `/openapi.json`, everything the website does is in the API, tenant isolation rules on every route ([docs/backend-step3.md](docs/backend-step3.md)), keyset paging for CDR search | The course's tools drive the API from the OpenAPI document. Keyset paging stays fast on large tables |
| Authentication | Signed JWT in an httpOnly cookie (15 min access, 7 day refresh); argon2id passwords; operator routes use a separate bearer token | No session store to replicate across API nodes |
| Network security | Cloud firewall opens only the public SIP, TLS, HTTPS and media ports on the edges. nftables allowlists per role on every host; internal services bind private IPs. Kamailio accepts carrier calls only from the carrier's IP and strips our internal headers from outside requests. Secrets only in Ansible Vault | The cloud firewall can't filter by source address, so the hosts do |

Detailed reasoning: [docs/spec-transition.md](docs/spec-transition.md) (telephony),
[docs/backend-for-team.md](docs/backend-for-team.md) (API),
[docs/billing-flows.md](docs/billing-flows.md) (billing),
[docs/hold-call-waiting.md](docs/hold-call-waiting.md) (hold and call waiting).

---

## 5. Developer guide

### 5.1 Repository structure

| Path | Contents |
|---|---|
| `services/shared` | Code shared by the API and ARI app: DB access, zod schemas (call destinations, IVR config), number classification, billing rules |
| `services/api` | Fastify API. `src/routes/` one file per resource, `src/billing/`, `src/numbers/` (DID provider), `src/openapi/` |
| `services/ari-app` | Call control. Entry points `inbound.ts` (carrier) and `device.ts` (phones); `router.ts`, `ring.ts`, `conversation.ts`, `voicemail.ts`; `cache.ts`, `cdr.ts`; `ari/` is our own ARI client |
| `services/web` | React dashboard and SIP.js softphone (`src/softphone/`) |
| `db/migrations`, `db/kamailio` | App schema (dbmate, plain SQL); Kamailio's schema plus our `subscriber` columns |
| `telephony/` | Kamailio, Asterisk and rtpengine templates. The header of `kamailio/kamailio.cfg.j2` explains every route |
| `infra/ansible` | `site.yml`, inventories, `group_vars`, one role per component |
| `loadtest/` | `sipp/` scenarios and pcaps, `api/` benchmarks, `diag/` production latency diagnostics |
| `dev/` | docker-compose, PGlite test server, setup scripts |

### 5.2 Where to read more

| Document | Read it when you |
|---|---|
| [docs/telephony-contract.md](docs/telephony-contract.md) | change tables or JSON the call path reads, or the softphone's SIP behaviour |
| [docs/split-contracts.md](docs/split-contracts.md) | touch inventory variables, ports, health checks, DB or S3 contracts |
| [docs/spec-transition.md](docs/spec-transition.md) | need the reasoning behind the telephony design |
| [docs/backend-for-team.md](docs/backend-for-team.md) | work on the API |
| [docs/billing-flows.md](docs/billing-flows.md) | work on purchases, invoices or past due |
| [docs/cloud-deploy.md](docs/cloud-deploy.md) | deploy or rebuild VMs |
| [docs/telephony-tests.md](docs/telephony-tests.md) | add or look for tests |
| [docs/monitoring.md](docs/monitoring.md) | add an alert or check, or need backups and restore |
| [docs/verify-backlog.md](docs/verify-backlog.md) | rely on or check an assumption about the platform or course services |
| [docs/incidents/](docs/incidents/) | want what production traffic revealed, with evidence |

### 5.3 Adding or changing a feature

- **API endpoint:** add a route in `services/api/src/routes/` following the tenant isolation rules
  ([docs/backend-step3.md](docs/backend-step3.md)). Its zod schema puts it in `/openapi.json`. Add
  a test in `services/api/test/`.
- **Schema:** add a new dbmate migration (never edit an applied one). If the call path reads the
  table, update [docs/telephony-contract.md](docs/telephony-contract.md) and the `pbx_config`
  NOTIFY triggers in the same PR.
- **Call behaviour:** change the ARI app module and add a spec test in
  `services/ari-app/test/spec/` (fake Asterisk + PGlite with the real migrations).
- **SIP or media config:** edit the template in `telephony/`, then run `npm run test:configs` and
  `npm test` (content checks in `services/ari-app/test/configs.test.ts`).
- **Infrastructure:** edit the role. A new shared variable, port or vault key also goes in
  [docs/split-contracts.md](docs/split-contracts.md).
- **Tests:** commands in §2.4; which test covers which spec section in
  [docs/telephony-tests.md](docs/telephony-tests.md).
- **Unverified assumptions:** add a row to [docs/verify-backlog.md](docs/verify-backlog.md) and
  close it with evidence once checked.

### 5.4 Debugging common problems

| Symptom | Check |
|---|---|
| Carrier call gets 403 | Source IP not in `carrier_cidrs` |
| Phone gets 401/407 repeatedly | The extension's `subscriber` row; replica lag right after creating it; `kamcmd ul.dump` on both edges |
| No audio or one-way audio | `rtpengine-ctl list sessions all` on the edge; `sngrep` for the SDP; `/var/log/pbx/call-audio.jsonl` (packets each way per leg) |
| Does an SRTP phone get valid audio when the RTP from Asterisk changes SSRC? | `loadtest/diag/remote.sh edge-2 py loadtest/diag/srtp-ssrc-replay.py --ip 10.0.0.42`: four ~6 s test sessions through that edge's rtpengine, decrypted as the phone would (usage in its header) |
| Every call to one pbx node gets 503 | ARI app down: `systemctl status pbx-ari-app`, `curl 127.0.0.1:9101/health` |
| Calls ignore a configuration change | `pbx_config` NOTIFY triggers (the cache refreshes within 30 s anyway) |
| API answers 503 | `curl :3000/ready` on the app node (DB + S3); local proxy stats; `patronictl list` |
| CDRs missing | ARI app's CDR spool and logs; they flush once the primary is back |
| Course dashboard shows high SIP or API latency | `loadtest/diag/`: `sip-retransmits.py` on an edge capture, `haproxy-slow.py`, `api-routes.sh` (usage in each file header) |
| Failures rise with load: our capacity, or something per call? | `loadtest/diag/`: `load-shape.py` on mon-1 (per 15 min: calls/min, % per outcome, silent legs, peak calls per pbx node, busiest CPU; a flat failure share = per-call cause, a rising one with a pinned VM = capacity), `sip-codes.py` on an edge (final replies by method and code; 487 is normal, look at 408/480/5xx), `invite-delay.py` on an edge (first reply time of our INVITEs to phones: clusters at 0.5/1.5/3.5/7.5 s = lost packets, spread out = slow phones). All read-only; usage in each file header |
| A failure or ticket at a known time: what did that call do? | On the pbx node: `journalctl -u pbx-ari-app -o cat \| grep '"msg":"call ended"'`. Each line has the call's SIP Call-ID (`sip`, the same id as in edge captures and `/var/log/pbx/call-audio.jsonl`) and its ordered route trace (`trace.steps`: route targets, business hours with local time, IVR digits, forwarding, ring results, transfers, voicemail) |
| What SIP did a phone, the carrier or a vendor exchange with us (any transport, TLS and browsers included)? | Each edge keeps 24 h of SIP history in `/var/log/pbx/sipdump` (hourly pcaps, decrypted; capped at 10 GB, 26 GB on edge-1, by the hourly `pbx-sipdump-prune` timer, oldest hours go first). `loadtest/diag/remote.sh edge-1 py loadtest/diag/sip-history.py --dir /var/log/pbx/sipdump --since 10:55 --until 11:00 --match <number or SIP user>` (also `--call-id`, `--method`, `--failed`, `--full`; usage in its header). On a live edge the window is capped at 2 h and the script caps its own memory (300 MB); for longer windows copy the pcaps off the edge first: a full-day scan once froze edge-1 for 11 minutes |
| Stale types after changing `services/shared` | `npm run build -w @pbx/shared` |

Other tools: `sngrep` (SIP call flow on an edge), `kamcmd dispatcher.list`,
`asterisk -rx "core show channels"`, Grafana on mon-1.

### 5.5 Known issues and future work

- Telephony assumptions still unchecked on the VMs (12 items, e.g. rtpengine kernel forwarding,
  ARI transfer event fields, Asterisk and rtpengine metrics endpoints): [docs/verify-backlog.md](docs/verify-backlog.md).
- Chaos drills on the deployed system (§3.6).
- REGISTER replies lost toward one course host (§3.3 #4), reported to the course staff.
- No rtpengine session failover and one DNS target for phones (§3.6).
- API: no login rate limiting; JWTs can't be revoked before they expire; SIP passwords are stored
  in plaintext so the softphone can fetch them (course-scope decision); no password change route.

---

## 6. Team process and contributions

### 6.1 Goals and how we set them

We took our goals from what the course grades (CLAUDE.md §1):
- **Fault tolerance:** every component survives the loss of any single VM, so every role runs on
  at least 2 VMs (the database on 3) and deploys are rolling.
- **Scale:** low p95 SIP response time and post-dial delay, and no failed or silent legs as load
  grows (§3).
- **Correct billing:** customers are never overcharged, enforced by price ceilings in the
  database.

When the course spec was published on 2026-11-08, we checked every early design assumption against
it ([docs/spec-transition.md](docs/spec-transition.md)) and reset the plan to match.

### 6.2 Members

**Daniel He** (`dhe30`): telephony; project lead
- *Responsibilities:* telephony (`telephony/`, `services/ari-app`, edge and pbx roles), repository
  maintenance.
- *Leadership:* proposed the tracks and tasks, wrote the shared spec ([CLAUDE.md](CLAUDE.md)) and
  the contracts between tracks, reviewed and merged most PRs.
- *Major contributions:*
  - telephony architecture, phase-1 VM, rebuild for the course spec (#2, #4);
  - cloud deployment: NAT'd edges, Let's Encrypt, website (#12, #16, #17, #20, #22, #23, #25);
  - scale-out: self-draining pbx deploys, media nodes and set generations, call cap, resize
    playbooks, new nodes (#77, #78, #83, #84, #87, #88, #123, #125, #126, #133, #135, #144, #148,
    #183, #187, #200);
  - fixed the Asterisk heap-corruption crashes (#186, #192, #193, #196–#198) and cross-node
    attended transfers (#191);
  - edge and data-tier reliability: SIP history, early 100 Trying, private-network phones and
    carrier, Garage Volumes, Patroni failsafe (#73, #124, #136, #137, #142, #146, #166, #194, #195,
    #220).
- *Tasks completed:* scaffold #1; verification backlog #15, #16, #19; support tickets API #14, #32;
  fixes to DID search, course adapters, softphone, routing page, pricing #13, #24, #26, #28, #29,
  #35, #37, #43; analyses and write-ups #40, #64, #65; tests #57, #59–#61; silent-leg and latency
  fixes #38, #46, #48, #56, #58, #62, #63; call fixes #66, #69, #70, #75, #82, #92, #93, #101, #102,
  #104, #107, #108, #112, #131, #150, #153; diagnostics #71, #72, #74, #90, #103, #105; operations
  #36, #67, #76, #89, #111, #119–#122, #134, #143, #199, #219.

**Aaron Peng** (`aaronp51`): backend
- *Responsibilities:* `services/api`, `services/shared`, `db/migrations`, the `api` role.
- *Major contributions:* the whole API in eight steps (#3, #5, #7, #8); billing: add-ons, weekly
  invoices, past due, prices by prefix (#11); the OpenAPI document.
- *Tasks completed:* test fixes #6; API deployment role #11;
  [docs/backend-for-team.md](docs/backend-for-team.md); first full README #30; production
  diagnostics and fixes (incident analyses, call-audio monitor, cross-account forwarding, uploads)
  #106, #151, #152, #156, #165, #218.

**Justin Cheng** (`JustinC0320`): frontend
- *Responsibilities:* `services/web`.
- *Major contributions:* the React dashboard and card payment flow (#18), the call routing page
  (#27), support tickets in the website (#31).
- *Tasks completed:* end-to-end testing on production as a customer: signup and users, softphone
  calls (internal and external), call routing.

**Muhammad Fahad Babar** (`muhammadfahadbabar-byte`): database and observability
- *Responsibilities:* data tier and monitoring roles (`etcd`, `postgres_patroni`, `db_local_proxy`,
  `objectstore`, `monitoring`, `backups`); after launch also pricing, vendor and DID balances,
  production deploys, the forecast tool and call-path fixes.
- *Coordination:* set our prices against the other groups' published price lists; kept the bank,
  DID provider and PSTN vendor balances topped up; deployed many releases and new nodes to
  production (pbx rollouts, edges, media nodes, app and db nodes), mostly off-peak.
- *Major contributions:*
  - the highly available data tier: etcd, Patroni + Postgres 16, local proxies, 3-node Garage (#9);
  - monitoring, alerting, nightly backups with restore test, synthetic call and codec quality test
    (#21, #33, #34, #44, #45, #53);
  - prepaid billing with automatic top-ups and live price lists (#94, #95, #185);
  - the cash and growth forecast tool (#158–#163, #188, #207, #221).
- *Tasks completed:* data-tier docs #10; scaling write-up #49; price updates #41, #52, #55, #80,
  #96, #109, #110, #114, #116–#118, #149, #155, #164, #168, #170, #172, #177, #184, #189, #201,
  #215–#217; call fixes (transfers, forwarding, recording, voicemail, ringing, Asterisk patch
  0002) #42, #79, #81, #86, #115, #130, #138, #139, #154, #169, #175, #176, #182, #190, #209–#212,
  #222; media and edge fixes #51, #127, #129, #140, #173, #178–#181, #214, #223, #227; capacity
  #99, #100, #202–#205; reliability and ops #39, #47, #50, #54, #85, #91, #97, #98, #113, #128, #132,
  #141, #145, #147, #157, #167, #171, #174, #206, #208, #213.

### 6.3 Communication and division of work

- **Communication:** a Discord group chat.
- **Division of work:** Daniel proposed the responsibilities and tasks, and each member chose
  theirs. The work was split into four tracks so they could proceed in parallel:
  - data tier (Muhammad);
  - telephony (Daniel);
  - API and web (Aaron, Justin);
  - monitoring and backups (Muhammad).
- **Contracts between tracks:** written interfaces let each track build and merge without waiting
  for the others. Changing a contract needed review from every track owner.
  - [docs/split-contracts.md](docs/split-contracts.md) fixes shared names, ports and variables.
  - [docs/telephony-contract.md](docs/telephony-contract.md) is the contract between the API and
    the call path.

### 6.4 Progress tracking and milestones

- **Pull requests:** every change went through a PR into `main` (225 merged, #1–#227, by 2026-12-07).
- **Assumptions:** the verification backlog tracked each open assumption with its evidence.
- **Deadlines:** we put the four tracks ahead of Ansible configuration, documentation and the API
  contract, and split large shared tasks such as production testing between members.

| # | Milestone | Target | Completed |
|---|---|---|---|
| 0 | Repo scaffold and layout | — | 10/26 |
| 1 | All-in-one telephony VM: IVR, recording, voicemail, hold, call waiting | 10/29 | 10/29 |
| 2 | API foundation (auth, tenants, staff, call configuration) | 11/08 | 11/08 |
| 3 | PBX rebuilt to the course spec | 11/09 | 11/09 |
| 4 | Data tier HA (Patroni, etcd, Garage, local proxies) | 11/09 | 11/10 |
| 5 | API complete (media, voicemail, call history, numbers, billing) | 11/10 | 11/11 |
| 6 | Frontend complete | 11/11 | 11/12 |
| 7 | First full cloud deployment on 10 VMs | 11/12 | 11/12 |
| 8 | Monitoring, alerts to Discord, nightly backups with restore test | — | 11/12 |
| 9 | Synthetic call every minute and codec quality test | — | 11/14 |
| 10 | pbx deploys drain by themselves; media moved to dedicated media nodes | — | 11/15 |
| 11 | Prepaid billing with automatic top-ups | — | 11/17 |
| 12 | Peak prep: pbx-4/5, pbx nodes resized to 8 vCPU, db resize playbook | — | 11/24 |
| 13 | Cash and growth forecast tool | — | 11/25 |
| 14 | Asterisk heap-corruption crashes fixed | — | 11/30 |
| 15 | Current size: 14 pbx and 22 media nodes | — | 12/01 |

From 11/13 on, live customer traffic set the work. Each problem it revealed got a written
investigation in [docs/incidents/](docs/incidents/) and a fix PR (#32–#227).
