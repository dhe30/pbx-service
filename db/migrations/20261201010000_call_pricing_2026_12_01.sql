-- migrate:up
-- Per-minute prices as set live on 2026-12-01 (UPDATEs of this row, no deploy): one list around the
-- clock. Standard: US $0.0065 (was $0.0066), incoming toll-free $0.0205 (was $0.022), international
-- vendor rate x1.04 (was x1.09). The alternate list holds the same values and is switched off
-- (alt_enabled, migration 20261201000000). Recorded here so a rebuilt database starts the same.
UPDATE call_pricing
   SET std_us_per_min = 0.0065, std_toll_free_in_per_min = 0.0205, std_intl_multiplier = 1.04,
       alt_us_per_min = 0.0065, alt_toll_free_in_per_min = 0.0205, alt_intl_multiplier = 1.04,
       alt_enabled = false;

-- migrate:down
UPDATE call_pricing
   SET std_us_per_min = 0.0066, std_toll_free_in_per_min = 0.022, std_intl_multiplier = 1.09,
       alt_us_per_min = 0.005, alt_toll_free_in_per_min = 0.01, alt_intl_multiplier = 1.0,
       alt_enabled = true;
