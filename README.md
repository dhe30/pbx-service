# pbx-service: a hosted virtual PBX

A multi-tenant cloud phone system for small businesses (CSE 356 course project). A business signs
up on our website, pays by card, buys numbers, configures call handling, and makes and takes calls
from SIP desk phones and a browser softphone. It runs on 10 VMs, keeps working under the course's
simulated customer load, and survives the loss of any one VM.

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

Phones and browsers only ever talk to two public **edge** VMs. The edges route SIP (Kamailio) and
relay and transcode all audio (rtpengine). Calls go to private **pbx** VMs, where Asterisk handles
the media work and a Node app decides what each call does. The API and website run on private
**app** VMs and write configuration to Postgres. The call path reads that configuration from an
in-memory cache, so calls don't wait on the database.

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
| Media relay | rtpengine 26.0 | edge-1, edge-2 | Relays all audio; transcodes; terminates WebRTC (ICE, DTLS-SRTP) and SRTP-SDES |
| TLS front end | HAProxy 3.0 | edge-1, edge-2 | HTTPS for the website and API, WSS for the softphone |
| Media server | Asterisk 22 | pbx-1..pbx-3 (private) | Bridges, prompts, music on hold, recording, DTMF. No call logic in its dialplan |
| Call control | Node/TypeScript ARI app (`services/ari-app`) | pbx-1, pbx-2 | IVR, ringing, forwarding, voicemail, transfers, CDRs and rating |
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
               | SIP + RTP/SRTP          |                  (carrier SIP)   (Stripe clone)
               v                         v                        |               ^
  +----------------------- edge-1 / edge-2 (public IPs) -------+  |               |
  |  Kamailio (registrar, routing)  <--DMQ-->  peer edge        |<-+               |
  |  rtpengine (all media, transcoding, WebRTC)                 |                  |
  |  HAProxy :443 (HTTPS -> API / web, WSS -> Kamailio)         |                  |
  +-------|-----------------------|-----------------------|-----+                  |
          | SIP (dispatcher,      | RTP, PCMU only        | HTTP                   |
          |  hash on account)     |                       v                        |
  +-------v-----------------------v------+        +-------------------+            |
  | pbx-1 / pbx-2: Asterisk + ARI app    |        | app-1 / app-2:    |------------+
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
  account, and rtpengine rewrites the SDP so the Asterisk side is PCMU. The dispatcher picks the
  pbx node for that account. The ARI app sends 180 Ringing at once, then follows the number's
  destination (IVR, ring group, extension, ...).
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
- The cloud firewall opens ports to every source, so source filtering is done on the hosts
  (nftables) and in Kamailio.
- Course services: DID provider (DIDWW v3 API), US and international PSTN vendors (SIP + digest
  auth), payment gateway (Stripe clone, no webhooks), bank with prepaid vendor balances (a vendor
  at $0 stops working).
- The group domain's A record and SRV records (`_sip._udp`, `_sips._tcp`) are set on the course
  Group tab; one Let's Encrypt certificate covers HTTPS, WSS and SIP TLS.
- Production size (2026-12-07): 2 edge, 22 media, 14 pbx, 2 app, 3 db, 1 mon.

Every assumption, with how it was checked: [docs/verify-backlog.md](docs/verify-backlog.md).

---

## 3. Scaling and load handling

**Summary.**
- **SIP:** our server answers in under 5 ms. The remaining SIP and API tail latency is mostly
  packets lost on the platform network, which cost a full protocol retransmit timer each.
  - Where the hop is ours, we shortened those timers.
  - Where it isn't (replies lost on the way to one course host), we measured it and reported it.
- **Load:** we moved the database off the call-setup path and removed per-call costs that grew
  with load.
- **Failures:** each silent-call cause found under real traffic was traced to one SIP/SDP
  interaction and fixed.
- **Still open:** transcoding CPU on 1-vCPU edges is the expected first capacity limit and hasn't
  been load-tested on the deployed system.

### 3.1 What grows with load

The course grades: completed calls per minute; failed, silent or misrouted legs and failed
registrations; p95 SIP response time (REGISTER, INVITE → first response, BYE, re-INVITE); p95
post-dial delay; API latency; outages. Each resource grows with something different:

| Resource | Grows with | Where |
|---|---|---|
| SIP signaling | devices × re-registration rate, plus calls/s × devices per extension | Kamailio (edges) |
| Media | concurrent legs × transcoding cost of each codec pair | rtpengine (edges) |
| Call control | concurrent calls, calls/s | Asterisk + one Node process per pbx node |
| Database | calls/s (CDRs) + API requests/s + billing | one Patroni primary |

### 3.2 How we found bottlenecks

- **Before launch:** we traced every request type (REGISTER, incoming call, outgoing call,
  re-INVITE, API write) through the design. For each step we counted database round trips,
  blocking workers and work that grows with load. These findings are listed in §3.4.
- **After launch:** the course's real traffic was our load test. We compared four views of the
  same requests to find where time or audio was lost:
  - the course dashboard's histograms;
  - Prometheus metrics;
  - HAProxy request timings;
  - packet captures on the edges, plus rtpengine's per-leg packet counts.

  The scripts are in `loadtest/diag/`. Each investigation has a write-up in
  [docs/incidents/](docs/incidents/).

### 3.3 Bottlenecks measured in production

**1. SIP response time: lost packets × retransmit timers.**
- *Evidence:*
  - **Our tail is resends, not slow work.** In the course's histogram (2026-11-15), 2,644 of our
    38,628 SIP transactions took 500–750 ms but only 6 took 300–500 ms. That is a UDP request
    resent after SIP's 500 ms timer.
  - **We answer fast, and our replies get lost.** Pairing every REGISTER in 11 h of edge capture
    with our reply: we answer in 4.5 ms at p99, but 4.3% of our replies to the course's phone
    simulator (130.245.136.125) never arrive. To the other course hosts, through the same socket
    in the same hours, the loss is 0.1–0.7%.
  - **It isn't edge-1's load.** Its kernel drop counters stayed at 0.
  - **Private hops lose packets too, about 0.5%.** One lost rtpengine command held a re-INVITE's
    200 OK for 1.008 s, its full timeout.
- *Change:* hops we own retry sooner:
  - Kamailio resends to Asterisk and the peer edge after 100 ms (it waited 500 ms);
  - Asterisk's retransmit timer (T1) is 100 ms;
  - rtpengine commands time out after 100 ms, with 7 tries (1 s before).
- *Effect:*
  - A loss on a private hop costs ~0.1 s instead of 0.5–1 s. INVITE p95 is 10–50 ms.
  - **Open:** REGISTER p95 stays ~600 ms while the course host keeps losing replies, and its
    REGISTERs are ~95% of our transactions. Reported to the course staff.
  - We did not resize edge-1: nothing measured blames it, and with one public IP a resize is an
    outage.
- [docs/incidents/2026-11-15-latency-tail.md](docs/incidents/2026-11-15-latency-tail.md)

**2. API latency tail: lost SYNs and uncached DID provider lookups.**
- *Evidence:*
  - **2026-11-13:** the course measured an API p99 of 3.6 s, but the API's own p99 was 0.19 s.
    HAProxy logs showed 47 of 6,021 requests spending ~1 s connecting to an app node, which is
    the kernel's retry after a lost SYN.
  - **2026-11-15:** 25 of the API's 35 requests over 1 s were `GET /numbers/countries`,
    `/regions` and `/cities` at ~1.05 s each. They called the DID provider on every request.
- *Change:*
  - HAProxy gives up on a connect after 250 ms and retries, the last try on the other app node.
    It also keeps and reuses connections to the app nodes (PR #39).
  - The three lists are cached per API process for 1 h and refreshed in the background (PR #63).
- *Effect:*
  - A lost SYN to an app node costs 0.25 s instead of 1–3 s.
  - The list routes no longer wait on the provider after the first request.
  - **Open:** the course's remaining 3–5 s requests were not slow at our HAProxy (its slowest
    request was 2.9 s), and every provider has them, including one with no customers.

**3. Silent and failed legs** (graded as failures). Each was found by comparing what each side
sent (rtpengine packet counts per direction, edge captures), reproduced, then fixed.
- **Codec switched mid-call.** After the answer, Asterisk sent a caller-ID update (re-INVITE).
  rtpengine turned it into a 5-codec offer to the phone, and at the phone's next 30 s refresh we
  switched codec while it kept PCMU. Fix: `send_connected_line=no`. Trade-off: no mid-call
  caller-ID update. [Write-up](docs/incidents/2026-11-14-codec-flip.md).
- **TLS phones silent (1 of 5 calls).** A phone answering with crypto suite tag 1 matched nothing,
  because rtpengine numbers its own offered suites and puts `AES_CM_128_HMAC_SHA1_80` 7th. Fix:
  offer only the two `AES_CM_128` suites.
- **G.723 phones silent (3 of 3 such answers).** A G.723 answer with an `fmtp` line plus DTMF made
  rtpengine 26.0.1 send Asterisk an answer with no audio codec. Fix: `reuse-codecs` on exactly
  those answers. [Write-up](docs/incidents/2026-11-15-g723-dtmf-answer.md).
- **Phones that never rang.** INVITEs to UDP phones were 1,602–1,609 bytes, above the edges'
  1,450-byte path MTU, so they were fragmented, and NATs that drop fragments lost them. Fix:
  ~220 bytes fewer headers.
- **Misrouted legs** in the first customer's call records: the caller's own number was rung back
  when it was also listed as the extension's external number, and blocked calls were recorded
  twice. Both fixed. [Write-up](docs/incidents/2026-11-13-first-customer.md).
- *Effect:* silent legs are now caught automatically by the per-call audio record and the codec
  quality test (§2.4).

**4. Post-dial delay: account cache reload.**
- *Evidence:* the synthetic call's first call each minute got 180 Ringing after 156 ms, and a
  call seconds later after 12 ms. An account's cached configuration expired after 30 s, and the
  next call waited for 9 queries to the primary. A small business rarely calls twice within
  30 s, so almost every call paid this.
- *Change:* configurations of accounts active in the last 10 minutes are reloaded in the
  background every 15 s.
- *Effect:* ~150 ms less post-dial delay, with the same 30 s freshness bound (so a paid account
  is still unblocked within the required minute).

**5. Database replicas wasting CPU.**
- *Evidence:* with almost no load, the replicas used ~31% CPU (the leader 9%). Patroni's
  replication connection to its own Postgres was refused 17 times a second, each time logging a
  traceback.
- *Change:* one `pg_hba` rule, applied by reload.
- *Effect:* 6–11% CPU. That CPU goes back to the reads the replicas serve (SIP authentication).

**6. Password hashing.**
- *Evidence:* with the library's default argon2id settings, one API process did ~28 hashes/s,
  with p95 1.1 s at 32 concurrent logins (`loadtest/api/argon2-bench.mjs`). The limit was
  memory, so a bigger thread pool didn't help.
- *Change:* OWASP's minimum argon2id settings (19 MiB, 2 passes). Old hashes still verify.
- *Effect:* ~160 hashes/s, p95 0.2 s. Measured on a 16-vCPU dev machine, not yet on an app VM.

### 3.4 Bottlenecks removed before launch (request-path analysis)

Most are pinned by a test (`services/ari-app/test/`, rendered-config checks), so a later edit
can't quietly undo them.

| Bottleneck | Change | Why it helps |
|---|---|---|
| Every REGISTER wrote to the DB primary, and Kamailio's workers block during each query. Registrations grow with devices, not calls | Registrations in Kamailio memory, replicated between edges (DMQ). Authentication reads go to replicas | REGISTER never touches the primary, and a 10–30 s primary failover no longer stops SIP |
| Several DB queries before answering a call, and 3 row writes per call | 180 Ringing before any lookup. Configuration from a per-node cache. CDRs spooled to local disk and inserted in batches after hangup | No DB round trip during call setup. A DB outage delays CDRs but loses none |
| Every ARI event was offered to every active call: cost grew with calls² | Events indexed by channel; parallel originate for simultaneous ring | O(1) work per event |
| Round-robin dispatch put an account's two calls on different Asterisks, which breaks attended transfer | Dispatcher hashes on the account id | An account's calls share one node; failover follows the hash order |
| Flood protection (pike) would block the course's simulators, which send a lot from few IPs | Course ranges bypass pike | Simulated load isn't dropped; internet scanners still are |

### 3.5 How the parts affect each other

- **Media vs. signaling:** rtpengine and Kamailio share each edge's single vCPU, so a transcoding
  spike would slow SIP responses.
  - Kernel forwarding takes plain relaying off the CPU.
  - The carrier and the US vendor use PCMU, so their legs don't transcode.
  - A `media` inventory group can move rtpengine to its own VMs.
- **Calls vs. database:** CDR inserts, the API and billing all write to one primary. The call path
  only reads from its cache and writes after hangup, so heavy API use or a failover slows CDR
  inserts, not calls.
- **CDR writes vs. search:** `cdrs` is insert-only with indexes for partial-number search. The
  batch flush interval trades how fast a call shows up in search against transactions on the
  primary.
- **Billing vs. calls:**
  - Rating happens at hangup from an in-memory rate deck, so billing only sums rows.
  - The weekly billing scheduler runs in every API process. Each unit of work is claimed with
    `FOR UPDATE SKIP LOCKED`, so the nodes split work with no leader and no double charges.
- **Affinity vs. balance:** hashing on the account keeps transfers working but puts a large
  account on one pbx node. `pbx_active_calls` per node shows whether that becomes a problem.

### 3.6 Trade-offs and open limits

- **No load ramp on the deployed system yet.** We expect transcoding CPU on the 1-vCPU edges to be
  the first limit, and plan to resize the edges or add `media` nodes when measurements show it.
  Every VM is on the smallest plan to keep cost down.
- **Losing an edge drops the calls whose audio it carries:** there is no floating IP to move
  rtpengine sessions. Phones registered through the domain also need a manual DNS change (one
  SRV target); carrier calls fail over through the trunk group.
- **Registrations live only in memory.** If both edges restart at once, phones must re-register,
  so edges are always deployed one at a time.
- **All writes go to one Postgres primary.** Partitioning `cdrs` and serving search from replicas
  are the next steps.
- **The kill-a-VM-under-load chaos drills (CLAUDE.md §16) have not been run.**

---

## 4. Design decisions

| Area | Decision | Reason |
|---|---|---|
| Stack | Kamailio + rtpengine + Asterisk with call logic in a Node ARI app; Ansible, no Kubernetes | Each tool does what it is built for. Call logic in TypeScript is testable without telephony hardware. For 10 VMs, Ansible is simpler than an orchestrator |
| Registrar | Kamailio, not Asterisk. Registrations in memory, replicated with DMQ, with a Path header naming the edge that holds the phone's connection | Any pbx node reaches any phone by sending to Kamailio. Registrations stay off the database |
| Media and codecs | rtpengine anchors every call. The Asterisk side is always PCMU; phones, carriers and vendors are offered all five codecs; browsers get PCMU | Asterisk needs decoded audio for prompts, recording and voicemail, and lacks free G.723.1/Opus support. Transcoding happens in one scalable place, and browser legs never transcode |
| WebRTC and TLS phones | rtpengine terminates DTLS-SRTP and SRTP-SDES; Kamailio serves TLS on 5061 with the same Let's Encrypt certificate as HAProxy | Asterisk nodes stay private, with no TURN server or public IPs |
| Load balancing | SIP: Kamailio dispatcher hashing on the account, failover on 500/503/timeout. HTTP: HAProxy on each edge, health check on `/ready`, retry on another node. Carrier: trunk group with both edges | Transfers need an account's calls on one Asterisk. Rolling deploys cause no failed requests |
| Concurrency | One Node process per pbx node, in-memory call state, indexed event bus. If the app is down, Asterisk answers 503 and Kamailio tries the other node | Single-threaded state per call is simple; a crash loses only that node's calls in progress |
| Caching | Per-node account snapshot, invalidated by Postgres `NOTIFY`, 30 s maximum age, refreshed in the background for active accounts. DID → account cache in Kamailio. DID provider lists cached in the API | No database round trip on call setup (§3.3 #4, §3.4) |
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
| What SIP did a phone, the carrier or a vendor exchange with us (any transport, TLS and browsers included)? | Each edge keeps 12 h of SIP history in `/var/log/pbx/sipdump` (hourly pcaps, decrypted; capped at 10 GB by the hourly `pbx-sipdump-prune` timer, oldest hours go first). `loadtest/diag/remote.sh edge-1 py loadtest/diag/sip-history.py --dir /var/log/pbx/sipdump --since 10:55 --until 11:00 --match <number or SIP user>` (also `--call-id`, `--method`, `--failed`, `--full`; usage in its header). On a live edge the window is capped at 2 h and the script caps its own memory (300 MB); for longer windows copy the pcaps off the edge first: a full-day scan once froze edge-1 for 11 minutes |
| Stale types after changing `services/shared` | `npm run build -w @pbx/shared` |

Other tools: `sngrep` (SIP call flow on an edge), `kamcmd dispatcher.list`,
`asterisk -rx "core show channels"`, Grafana on mon-1.

### 5.5 Known issues and future work

- Telephony assumptions still unchecked on the VMs (12 items, e.g. rtpengine kernel forwarding,
  ARI transfer event fields, Asterisk and rtpengine metrics endpoints): [docs/verify-backlog.md](docs/verify-backlog.md).
- Load ramp and chaos drills on the deployed system (§3.6).
- REGISTER replies lost toward one course host (§3.3 #1), reported to the course staff.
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
  `objectstore`, `monitoring`, `backups`); after launch also pricing, the forecast tool and
  call-path fixes.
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
  #222; media and edge fixes #51, #127, #129, #140, #173, #178–#181, #214, #223; capacity #99, #100,
  #202–#205; reliability and ops #39, #47, #50, #54, #85, #91, #97, #98, #113, #128, #132, #141,
  #145, #147, #157, #167, #171, #174, #206, #208, #213.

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

- **Pull requests:** every change went through a PR into `main` (222 merged, #1–#223, by 2026-12-04).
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
| 8 | pbx deploys drain by themselves; media moved to dedicated media nodes | — | 11/15 |
| 9 | Prepaid billing with automatic top-ups | — | 11/17 |
| 10 | Peak prep: pbx-4/5, pbx nodes resized to 8 vCPU, db resize playbook | — | 11/24 |
| 11 | Asterisk heap-corruption crashes fixed | — | 11/30 |
| 12 | Current size: 14 pbx and 22 media nodes | — | 12/01 |

From 11/13 on, live customer traffic set the work. Each problem it revealed got a written
investigation in [docs/incidents/](docs/incidents/) and a fix PR (#32–#223).
