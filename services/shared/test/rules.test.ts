import { describe, expect, it, vi } from 'vitest';
import {
  CALL_PRICING,
  DEFAULT_CALL_PRICING,
  PRICE_CEILINGS,
  PrefixTable,
  billableSeconds,
  billingPeriod,
  callPricingAt,
  callPricingForLeg,
  callPricingFromRow,
  classifyE164,
  intlCeilingPerMin,
  intlRetailPerMin,
  isOpen,
  normalizeCarrierNumber,
  normalizeDialed,
  parseRateDeckCsv,
  rateLeg,
  zonedMidnight,
} from '../src/index.js';

describe('§3 Outgoing calls: number formats', () => {
  it('US 10 digits and 1 + 10 digits', () => {
    expect(normalizeDialed('2015550123')).toBe('+12015550123');
    expect(normalizeDialed('12015550123')).toBe('+12015550123');
    expect(normalizeDialed('(201) 555-0123')).toBe('+12015550123');
    expect(normalizeDialed('201.555.0123')).toBe('+12015550123');
  });
  it('any number as E.164 (+) or with 011', () => {
    expect(normalizeDialed('+442071234567')).toBe('+442071234567');
    expect(normalizeDialed('011442071234567')).toBe('+442071234567');
    expect(normalizeDialed('01114165550123')).toBe('+14165550123');
  });
  it('rejects what is not a valid number (extensions are matched before this)', () => {
    expect(normalizeDialed('101')).toBeNull();
    expect(normalizeDialed('*98')).toBeNull();
    expect(normalizeDialed('0123456789')).toBeNull(); // NANP area codes start 2-9
    expect(normalizeDialed('2010550123')).toBeNull(); // exchange starts 2-9
    expect(normalizeDialed('+0123')).toBeNull();
    expect(normalizeDialed('')).toBeNull();
  });
  it('normalizes carrier-delivered numbers (digits without +)', () => {
    expect(normalizeCarrierNumber('12015550123')).toBe('+12015550123');
    expect(normalizeCarrierNumber('2015550123')).toBe('+12015550123');
    expect(normalizeCarrierNumber('442071234567')).toBe('+442071234567');
    expect(normalizeCarrierNumber('anonymous')).toBeNull();
    expect(normalizeCarrierNumber('')).toBeNull();
  });
});

describe('§1 Vendor by destination: US vendor for US, international vendor for everything else incl. non-US +1', () => {
  it('US numbers (incl. territories and toll-free)', () => {
    expect(classifyE164('+12015550123')).toEqual({ region: 'us', tollFree: false });
    expect(classifyE164('+17875550123').region).toBe('us'); // Puerto Rico
    expect(classifyE164('+18005550123')).toEqual({ region: 'us', tollFree: true });
  });
  it('Canada and Caribbean +1 countries are international', () => {
    expect(classifyE164('+14165550123')).toMatchObject({ region: 'intl', nanpCountry: 'CA' });
    expect(classifyE164('+16045550123')).toMatchObject({ region: 'intl', nanpCountry: 'CA' });
    expect(classifyE164('+18765550123')).toMatchObject({ region: 'intl', nanpCountry: 'JM' });
    expect(classifyE164('+18095550123')).toMatchObject({ region: 'intl', nanpCountry: 'DO' });
  });
  it('other country codes are international', () => {
    expect(classifyE164('+442071234567').region).toBe('intl');
    expect(classifyE164('+861012345678').region).toBe('intl');
  });
});

describe('§5 Rating: longest prefix wins', () => {
  const deck = parseRateDeckCsv('prefix,destination,price\n44,United Kingdom,0.02\n447,"United Kingdom, Mobile",0.05\n1,US,0.01\n');
  const t = new PrefixTable(deck);
  it('parses the rate deck CSV (header, quoted fields)', () => {
    expect(deck).toHaveLength(3);
    expect(deck[1]).toEqual({ prefix: '447', destination: 'United Kingdom, Mobile', perMin: 0.05 });
  });
  it('matches the longest prefix', () => {
    expect(t.match('+447700900123')?.prefix).toBe('447');
    expect(t.match('+442071234567')?.prefix).toBe('44');
    expect(t.match('+12015550123')?.prefix).toBe('1');
    expect(t.match('+33123456789')).toBeNull();
  });
});

describe('§5 Bill answered time in 30/6 increments', () => {
  it('30 s minimum, then 6 s steps', () => {
    expect(billableSeconds(0)).toBe(0);
    expect(billableSeconds(1)).toBe(30);
    expect(billableSeconds(30)).toBe(30);
    expect(billableSeconds(31)).toBe(36);
    expect(billableSeconds(36)).toBe(36);
    expect(billableSeconds(37)).toBe(42);
    expect(billableSeconds(95.2)).toBe(96);
  });
});

describe('§2 Prices stay under the ceilings', () => {
  it('defaults are below the per-minute ceilings', () => {
    expect(DEFAULT_CALL_PRICING.usPerMin).toBeLessThanOrEqual(PRICE_CEILINGS.usPerMin);
    expect(DEFAULT_CALL_PRICING.tollFreeInPerMin).toBeLessThanOrEqual(PRICE_CEILINGS.tollFreeInPerMin);
  });
  it('international price <= 6x vendor rate (at least $0.06), and never below cost, for any vendor rate', () => {
    for (const vendor of [0, 0.001, 0.005, 0.01, 0.0123, 0.05, 0.3, 1.7]) {
      expect(intlRetailPerMin(vendor, DEFAULT_CALL_PRICING)).toBeLessThanOrEqual(intlCeilingPerMin(vendor) + 1e-9);
      expect(intlRetailPerMin(vendor, DEFAULT_CALL_PRICING)).toBeGreaterThanOrEqual(DEFAULT_CALL_PRICING.intlMinPerMin);
      expect(intlRetailPerMin(vendor, DEFAULT_CALL_PRICING)).toBeGreaterThan(vendor);
    }
  });
  it('the US price stays above what a typical US minute costs us', () => {
    // us-vendor-rates.csv, 2026-11-13: $0.006 for almost every US prefix; Hawaii $0.012 and Alaska
    // $0.015 are the exceptions. Since the 2026-11-15 price cut ($0.01) the
    // flat US price covers the ordinary US minute, not those two: a call there loses up to $0.005
    // a minute. Per-destination US pricing would close that gap (not done yet).
    const usVendorTypicalPerMin = 0.006;
    expect(DEFAULT_CALL_PRICING.usPerMin).toBeGreaterThan(usVendorTypicalPerMin);
    // Incoming toll-free (since 2026-11-29): a market price under the ceiling, checked above.
    expect(DEFAULT_CALL_PRICING.tollFreeInPerMin).toBeGreaterThan(0);
  });
});

describe('§5 Usage rules per leg', () => {
  const p = DEFAULT_CALL_PRICING;
  it('internal and plain incoming are free', () => {
    expect(rateLeg({ chargeClass: 'internal', answeredSec: 600, costPerMin: 0 }, p, 0).charge).toBe(0);
    expect(rateLeg({ chargeClass: 'incoming', answeredSec: 600, costPerMin: 0 }, p, 0).charge).toBe(0);
  });
  it('US uses included seconds first', () => {
    const r = rateLeg({ chargeClass: 'us', answeredSec: 95, costPerMin: 0.01 }, p, 60);
    expect(r).toMatchObject({ billableSec: 96, includedSec: 60 });
    expect(r.charge).toBeCloseTo((36 * p.usPerMin) / 60, 6);
    expect(r.cost).toBeCloseTo((95 * 0.01) / 60, 6);
  });
  it('international and incoming toll-free never use included minutes', () => {
    expect(rateLeg({ chargeClass: 'intl', answeredSec: 60, costPerMin: 0.02 }, p, 99999).includedSec).toBe(0);
    expect(rateLeg({ chargeClass: 'toll_free_in', answeredSec: 60, costPerMin: 0.025 }, p, 99999).includedSec).toBe(0);
  });
});

describe('§5 Billing period: seven days from midnight (account time zone) on the signup weekday', () => {
  it('starts at local midnight of the signup day and repeats every 7 days', () => {
    const tz = 'America/New_York';
    const signup = new Date('2026-11-04T19:30:00Z'); // Wed 14:30 New York
    const p0 = billingPeriod(tz, signup, signup);
    expect(p0.startDate).toBe('2026-11-04');
    expect(p0.start.toISOString()).toBe('2026-11-04T05:00:00.000Z'); // EST midnight
    expect(p0.end.toISOString()).toBe('2026-11-11T05:00:00.000Z');
    expect(billingPeriod(tz, signup, new Date('2026-11-11T04:59:59Z')).startDate).toBe('2026-11-04');
    expect(billingPeriod(tz, signup, new Date('2026-11-11T05:00:00Z')).startDate).toBe('2026-11-11');
  });
  it('handles the DST change inside a period (period start stays local midnight)', () => {
    const tz = 'America/New_York';
    const signup = new Date('2026-10-28T16:00:00Z'); // Wed, EDT
    const p = billingPeriod(tz, signup, new Date('2026-11-05T12:00:00Z')); // after DST ends (Nov 1)
    expect(p.start.toISOString()).toBe('2026-11-04T05:00:00.000Z'); // EST
    expect(billingPeriod(tz, signup, signup).end.toISOString()).toBe('2026-11-04T05:00:00.000Z');
    expect(zonedMidnight(2026, 10, 28, tz).toISOString()).toBe('2026-10-28T04:00:00.000Z'); // EDT
  });
  it('uses the account time zone, not the server’s', () => {
    const signup = new Date('2026-11-04T23:30:00Z'); // Wed in UTC, still Wed 15:30 in LA, Thu 08:30 in Tokyo
    expect(billingPeriod('America/Los_Angeles', signup, signup).startDate).toBe('2026-11-04');
    expect(billingPeriod('Asia/Tokyo', signup, signup).startDate).toBe('2026-11-05');
  });
});

describe('§3 Business hours in the account time zone', () => {
  const weekdays9to5 = { intervals: [1, 2, 3, 4, 5].map((day) => ({ day, start: '09:00', end: '17:00' })) };
  it('open on a weekday afternoon, closed in the evening and on weekends', () => {
    const tz = 'America/New_York';
    expect(isOpen(weekdays9to5, tz, new Date('2026-11-04T15:00:00Z'))).toBe(true); // Wed 10:00 EST
    expect(isOpen(weekdays9to5, tz, new Date('2026-11-04T22:30:00Z'))).toBe(false); // Wed 17:30
    expect(isOpen(weekdays9to5, tz, new Date('2026-11-07T15:00:00Z'))).toBe(false); // Sat
    expect(isOpen(weekdays9to5, tz, new Date('2026-11-04T14:00:00Z'))).toBe(true); // 09:00 exactly
    expect(isOpen(weekdays9to5, tz, new Date('2026-11-04T22:00:00Z'))).toBe(false); // 17:00 exactly (end exclusive)
  });
  it('the same instant can be open in one zone and closed in another', () => {
    const at = new Date('2026-11-04T15:00:00Z');
    expect(isOpen(weekdays9to5, 'America/New_York', at)).toBe(true); // 10:00
    expect(isOpen(weekdays9to5, 'America/Los_Angeles', at)).toBe(false); // 07:00
  });
  it('intervals past midnight and 24:00', () => {
    const night = { intervals: [{ day: 5, start: '22:00', end: '02:00' }] }; // Fri 22:00 -> Sat 02:00
    const tz = 'UTC';
    expect(isOpen(night, tz, new Date('2026-11-06T23:00:00Z'))).toBe(true); // Fri 23:00
    expect(isOpen(night, tz, new Date('2026-11-07T01:30:00Z'))).toBe(true); // Sat 01:30
    expect(isOpen(night, tz, new Date('2026-11-07T02:00:00Z'))).toBe(false);
    expect(isOpen({ intervals: [{ day: 3, start: '00:00', end: '24:00' }] }, tz, new Date('2026-11-04T23:59:00Z'))).toBe(true);
  });
});

describe('callPricingForLeg', () => {
  it('rates a leg by the list in effect when it ended, not by the row', () => {
    vi.stubEnv('ALT_PRICING', 'on');
    try {
      const row = { ...DEFAULT_CALL_PRICING, ...CALL_PRICING.alt }; // row not switched back yet
      // Ended 08:00:53 New York (EST): standard list, though the row still holds the alternate one.
      const after = callPricingForLeg(row, new Date('2026-11-22T13:00:53Z'));
      expect(after).toEqual({ ...DEFAULT_CALL_PRICING, ...CALL_PRICING.standard });
      // Ended 00:00:10: alternate list, though the row still holds the standard one.
      const inside = callPricingForLeg(DEFAULT_CALL_PRICING, new Date('2026-11-22T05:00:10Z'));
      expect(inside).toEqual({ ...DEFAULT_CALL_PRICING, ...CALL_PRICING.alt });
      expect(inside.tollFreeInCostPerMin).toBe(DEFAULT_CALL_PRICING.tollFreeInCostPerMin);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('row alt_enabled=false: the standard list at night, even while the row still holds the alternate one', () => {
    vi.stubEnv('ALT_PRICING', 'on');
    try {
      const row = {
        us_per_min: 0.005, toll_free_in_per_min: 0.01, intl_multiplier: 1.0, // alternate, not switched back yet
        std_us_per_min: 0.0066, std_toll_free_in_per_min: 0.022, std_intl_multiplier: 1.09,
        alt_us_per_min: 0.005, alt_toll_free_in_per_min: 0.01, alt_intl_multiplier: 1.0,
      };
      const night = new Date('2026-11-22T07:00:00Z'); // 02:00 New York
      expect(callPricingForLeg(callPricingFromRow(row), night).tollFreeInPerMin).toBe(0.01);
      for (const off of [false, 'false', 'f']) {
        const p = callPricingFromRow({ ...row, alt_enabled: off });
        expect(p.altEnabled).toBe(false);
        const leg = callPricingForLeg(p, night);
        expect([leg.usPerMin, leg.tollFreeInPerMin, leg.intlMultiplier]).toEqual([0.0066, 0.022, 1.09]);
      }
      expect(callPricingFromRow({ ...row, alt_enabled: true }).altEnabled).toBeUndefined();
      expect(callPricingFromRow({ ...row, alt_enabled: null }).altEnabled).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps the row unchanged with ALT_PRICING=off', () => {
    vi.stubEnv('ALT_PRICING', 'off');
    try {
      const row = { ...DEFAULT_CALL_PRICING, usPerMin: 0.02 };
      expect(callPricingForLeg(row, new Date('2026-11-22T07:00:00Z'))).toBe(row);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('price lists from the call_pricing row (no deploy for a per-minute price change)', () => {
  const row = {
    us_per_min: '0.006600', toll_free_in_per_min: '0.025000', intl_multiplier: '1.0900', intl_min_per_min: '0.010000',
    toll_free_in_cost_per_min: '0.025000',
    std_us_per_min: 0.0065, std_toll_free_in_per_min: 0.017, std_intl_multiplier: 1.08,
    alt_us_per_min: 0.0049, alt_toll_free_in_per_min: 0.009, alt_intl_multiplier: 1.01,
  };

  it('reads both lists from the std_* / alt_* columns', () => {
    const p = callPricingFromRow(row);
    expect(p.lists).toEqual({
      standard: { usPerMin: 0.0065, tollFreeInPerMin: 0.017, intlMultiplier: 1.08 },
      alt: { usPerMin: 0.0049, tollFreeInPerMin: 0.009, intlMultiplier: 1.01 },
    });
    expect(p.tollFreeInPerMin).toBe(0.025); // current columns as stored
    expect(p.tollFreeInCostPerMin).toBe(0.025);
  });

  it('without the list columns (before the migration, or NULL) the code lists apply', () => {
    const { std_us_per_min: _, ...partial } = row;
    expect(callPricingFromRow(partial).lists).toBeUndefined();
    expect(callPricingFromRow({ ...row, alt_toll_free_in_per_min: null }).lists).toBeUndefined();
    expect(callPricingFromRow(null)).toBe(DEFAULT_CALL_PRICING);
  });

  it('a leg is rated with the row’s list in force when it ended', () => {
    vi.stubEnv('ALT_PRICING', 'on');
    try {
      const p = callPricingFromRow(row);
      const std = callPricingForLeg(p, new Date('2026-11-22T15:00:00Z')); // 10:00 New York
      expect([std.usPerMin, std.tollFreeInPerMin, std.intlMultiplier]).toEqual([0.0065, 0.017, 1.08]);
      const alt = callPricingForLeg(p, new Date('2026-11-22T07:00:00Z')); // 02:00 New York
      expect([alt.usPerMin, alt.tollFreeInPerMin, alt.intlMultiplier]).toEqual([0.0049, 0.009, 1.01]);
      expect(callPricingAt(new Date('2026-11-22T15:00:00Z'), p.lists)).toEqual(p.lists!.standard);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
