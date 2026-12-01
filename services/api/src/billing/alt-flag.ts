import { altFlagFromRow, setAltPricingFlag, type Sql } from '@pbx/shared';
import type { FastifyBaseLogger } from 'fastify';

// The night (alternate) price list's on/off switch, call_pricing.alt_enabled (2026-12-01):
//   UPDATE call_pricing SET alt_enabled = false;   -- standard prices around the clock
//   UPDATE call_pricing SET alt_enabled = true;    -- night list 00:00-08:00 New York again
// planAt / pricesAt (plan and item prices: signup, purchases, renewals, GET /billing/prices) are
// synchronous, so every API process keeps a copy of the column (@pbx/shared setAltPricingFlag) and
// refreshes it here, whether or not it runs the billing scheduler. A failed read keeps the last value.

/** Reads call_pricing.alt_enabled once into this process's flag. Returns the value read. */
export async function refreshAltPricingFlag(sql: Sql): Promise<boolean> {
  const [r] = await sql<{ row: Record<string, unknown> }[]>`select to_jsonb(p) as row from call_pricing p limit 1`;
  const on = altFlagFromRow(r?.row);
  setAltPricingFlag(on);
  return on;
}

/** Refreshes the flag now and every `intervalMs`. Returns a stop function. */
export async function startAltPricingFlagRefresh(sql: Sql, log: FastifyBaseLogger, intervalMs = 15_000): Promise<() => void> {
  let last: boolean | null = null;
  const tick = async () => {
    try {
      const on = await refreshAltPricingFlag(sql);
      if (on !== last) log.info({ altPricing: on }, on ? 'night price list enabled' : 'night price list disabled');
      last = on;
    } catch (err) {
      log.warn({ err }, 'alt_enabled read failed; keeping the last value');
    }
  };
  await tick();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
