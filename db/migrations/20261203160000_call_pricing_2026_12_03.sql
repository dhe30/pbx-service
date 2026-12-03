-- migrate:up
-- Per-minute prices as set live on 2026-12-03 16:23 UTC (UPDATE of this row, no deploy): US $0.0067
-- (was $0.0065), incoming toll-free $0.023 (was $0.0205), international vendor rate x1.10 (was
-- x1.04). One list around the clock (alt_enabled stays false). Recorded here so a rebuilt database
-- starts the same.
UPDATE call_pricing
   SET std_us_per_min = 0.0067, std_toll_free_in_per_min = 0.023, std_intl_multiplier = 1.10,
       alt_us_per_min = 0.0067, alt_toll_free_in_per_min = 0.023, alt_intl_multiplier = 1.10;

-- migrate:down
UPDATE call_pricing
   SET std_us_per_min = 0.0065, std_toll_free_in_per_min = 0.0205, std_intl_multiplier = 1.04,
       alt_us_per_min = 0.0065, alt_toll_free_in_per_min = 0.0205, alt_intl_multiplier = 1.04;
