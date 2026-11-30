-- migrate:up transaction:false
-- Time-window reads of cdrs (the forecast tool's hourly snapshot: started_at >= t0 AND < t1 across
-- all accounts) had no usable index: every index starts with tenant_id, so each hour scanned the
-- whole table (3.2 M rows, 2.1 GB on 2026-11-30) and passed its 5 s timeout at peak.
-- BRIN: cdrs is insert-only in roughly started_at order, so a block-range index is a few kB and
-- costs inserts next to nothing. CONCURRENTLY: no lock against the ARI apps' CDR inserts while it
-- builds (needs transaction:false; one statement, so it also runs as-is in the test harness).
CREATE INDEX CONCURRENTLY IF NOT EXISTS cdrs_started_brin ON cdrs USING brin (started_at);

-- migrate:down transaction:false
DROP INDEX CONCURRENTLY IF EXISTS cdrs_started_brin;
