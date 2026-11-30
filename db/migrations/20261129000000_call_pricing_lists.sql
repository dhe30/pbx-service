-- migrate:up
-- Both per-minute price lists live in the call_pricing row (2026-11-29). Until now the standard and
-- alternate lists were constants in services/shared/src/billing.ts (CALL_PRICING): the ARI app rates
-- each leg with the list in force when it ended, so changing a per-minute price meant restarting
-- every pbx node. Now the ARI apps and the API read the lists from these columns, and the
-- call_pricing_notify trigger reloads them everywhere:
--
--   UPDATE call_pricing SET std_toll_free_in_per_min = 0.018;   -- live within seconds, no restart
--
-- The current columns (us_per_min, toll_free_in_per_min, intl_multiplier) stay: they are the list in
-- force now, written by the API's billing scheduler from std_* / alt_* at the window edges.
-- NULL in any of a list's columns = the code's CALL_PRICING (the behaviour before this migration).
ALTER TABLE call_pricing
  ADD COLUMN std_us_per_min           numeric(12, 6) CHECK (std_us_per_min > 0 AND std_us_per_min <= 0.06),
  ADD COLUMN std_toll_free_in_per_min numeric(12, 6) CHECK (std_toll_free_in_per_min > 0 AND std_toll_free_in_per_min <= 0.06),
  ADD COLUMN std_intl_multiplier      numeric(8, 4)  CHECK (std_intl_multiplier > 0 AND std_intl_multiplier <= 6),
  ADD COLUMN alt_us_per_min           numeric(12, 6) CHECK (alt_us_per_min > 0 AND alt_us_per_min <= 0.06),
  ADD COLUMN alt_toll_free_in_per_min numeric(12, 6) CHECK (alt_toll_free_in_per_min > 0 AND alt_toll_free_in_per_min <= 0.06),
  ADD COLUMN alt_intl_multiplier      numeric(8, 4)  CHECK (alt_intl_multiplier > 0 AND alt_intl_multiplier <= 6);

-- The lists as in CALL_PRICING on main today.
UPDATE call_pricing
   SET std_us_per_min = 0.0066, std_toll_free_in_per_min = 0.018, std_intl_multiplier = 1.09,
       alt_us_per_min = 0.005,  alt_toll_free_in_per_min = 0.010, alt_intl_multiplier = 1.0;

-- migrate:down
ALTER TABLE call_pricing
  DROP COLUMN std_us_per_min,
  DROP COLUMN std_toll_free_in_per_min,
  DROP COLUMN std_intl_multiplier,
  DROP COLUMN alt_us_per_min,
  DROP COLUMN alt_toll_free_in_per_min,
  DROP COLUMN alt_intl_multiplier;
