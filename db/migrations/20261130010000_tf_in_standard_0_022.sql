-- migrate:up
-- Standard incoming toll-free price (2026-11-30): $0.018 -> $0.022 per minute. The alternate list
-- and every other price are unchanged. Live within seconds on every node (call_pricing_notify); the
-- API's billing scheduler copies it into the current columns at the next tick of the standard window.
UPDATE call_pricing SET std_toll_free_in_per_min = 0.022;

-- migrate:down
UPDATE call_pricing SET std_toll_free_in_per_min = 0.018;
