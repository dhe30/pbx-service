-- migrate:up
-- On/off switch for the night (alternate) price list, 00:00-08:00 America/New_York (2026-12-01).
-- Default true = the behaviour before this migration. To charge the standard list around the clock:
--
--   UPDATE call_pricing SET alt_enabled = false;   -- live within seconds, no restart
--
-- ARI apps: reloaded with the row (call_pricing_notify), every leg ending after that is rated with the
-- standard list. API: plan and item prices follow within 15 s (billing/alt-flag.ts), and the next
-- billing tick (<= BILLING_TICK_SEC) writes the standard list into the current columns.
-- Items already bought at night keep the price they were bought at (renewals never raise a price).
ALTER TABLE call_pricing ADD COLUMN alt_enabled boolean NOT NULL DEFAULT true;

-- migrate:down
ALTER TABLE call_pricing DROP COLUMN alt_enabled;
