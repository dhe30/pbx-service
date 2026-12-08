# 2026-12-03: voicemail and recordings filed up to an hour late

- From 18:00 UTC, "no message" / "no recording" tickets. Nothing was lost: voicemail was filed
  15-35 min late (p50), ~1 h at p95. The upload backlog peaked at ~14,300 files.
- Garage nodes lost each other ~18:00 and were restarted (db-3 18:46, db-2 18:54). Each then
  had ~500k blocks to resync, and PutObject took 25-31 s on db-2/db-3.
- On every pbx node the local HAProxy capped S3 at 4 connections per server (a runtime
  setting), so queued uploads got 503.
- Raising that cap to 32 (19:32-19:47) made the slow Garage nodes worse, and silent legs
  rose. Reverted.

## Fix

- Uploader: one sweep at a time, 4 upload slots, DB save timeouts (#218). Backlog cleared by 23:30.
- Volumes grown to 3000 GiB; the S3 cap kept in the config: 6 per server, 30 s queue (#220).
