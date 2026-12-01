import { addDays, daysBetween, isoDate, localDate, zonedMidnight } from './tz.js';

// Billing rules from the course spec (Project tab §5), shared by the ARI app (rates every leg as it
// writes the CDR) and the API (invoices, price display). Money is USD as a JS number rounded to
// 6 decimals (the DB stores numeric(12,6)).

/** "Bill answered time in 30/6 increments": first 30 s minimum, then 6 s steps. */
export function billableSeconds(answeredSec: number, firstIncrement = 30, nextIncrement = 6): number {
  if (!(answeredSec > 0)) return 0;
  const s = Math.ceil(answeredSec);
  if (s <= firstIncrement) return firstIncrement;
  return firstIncrement + Math.ceil((s - firstIncrement) / nextIncrement) * nextIncrement;
}

export function roundMoney(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

/**
 * Billing period containing `at`: "Seven days from midnight (account time zone) on the signup
 * weekday". Periods are aligned to local midnight of the signup day, every 7 calendar days.
 */
export function billingPeriod(tz: string, signupAt: Date, at: Date): { start: Date; end: Date; startDate: string } {
  const d0 = localDate(signupAt, tz);
  const dAt = localDate(at, tz);
  const k = Math.max(0, Math.floor(daysBetween(d0, dAt) / 7));
  const s = addDays(d0, 7 * k);
  const e = addDays(s, 7);
  return { start: zonedMidnight(s.year, s.month, s.day, tz), end: zonedMidnight(e.year, e.month, e.day, tz), startDate: isoDate(s) };
}

/** Per-minute prices we charge (table call_pricing). Defaults stay under the course ceilings. */
export interface CallPricing {
  /** US outgoing per minute once the plan's included minutes are used. Ceiling $0.06. */
  usPerMin: number;
  /** Incoming toll-free per minute. Ceiling $0.06. */
  tollFreeInPerMin: number;
  /** Other countries: vendor rate x this. Ceiling: 6x vendor rate (at least $0.06). */
  intlMultiplier: number;
  /** Floor for the international per-minute price. */
  intlMinPerMin: number;
  /** What DIDWW charges us per minute on answered incoming toll-free, when the number has no own value. */
  tollFreeInCostPerMin: number;
  /** Both price lists from the row (std_* / alt_* columns); absent = CALL_PRICING. */
  lists?: CallPricingLists;
  /** The row's alt_enabled flag: false = the standard list around the clock. Absent = true. */
  altEnabled?: boolean;
}

// Fallback when the call_pricing row can't be read. The live values are the row's (std_* / alt_*
// columns since migration 20261129000000_call_pricing_lists.sql); the API's billing scheduler
// switches the current columns to the alternate list during ALT_WINDOW.
// Costs: US vendor $0.006/min (Alaska $0.015), incoming toll-free $0.025/min.
export const DEFAULT_CALL_PRICING: CallPricing = {
  usPerMin: 0.0065,
  tollFreeInPerMin: 0.0205,
  intlMultiplier: 1.04,
  intlMinPerMin: 0.01,
  tollFreeInCostPerMin: 0.025,
};

/** The per-minute prices that change with the price list. */
export interface CallPricingSet {
  usPerMin: number;
  tollFreeInPerMin: number;
  intlMultiplier: number;
}
export interface CallPricingLists {
  standard: CallPricingSet;
  alt: CallPricingSet;
}
/** Fallback lists, used only while the row's std_* / alt_* columns are NULL (or absent). */
export const CALL_PRICING: CallPricingLists = {
  standard: { usPerMin: 0.0065, tollFreeInPerMin: 0.0205, intlMultiplier: 1.04 },
  alt: { usPerMin: 0.005, tollFreeInPerMin: 0.01, intlMultiplier: 1.0 },
};

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * The call_pricing row (snake_case keys, as `to_jsonb` returns them) -> CallPricing. A list is
 * taken from the row only when all three of its columns are set; otherwise `lists` is left out and
 * CALL_PRICING applies. No row = DEFAULT_CALL_PRICING.
 */
export function callPricingFromRow(r: Record<string, unknown> | null | undefined): CallPricing {
  if (!r) return DEFAULT_CALL_PRICING;
  const list = (p: 'std' | 'alt'): CallPricingSet | null => {
    const us = num(r[`${p}_us_per_min`]);
    const tf = num(r[`${p}_toll_free_in_per_min`]);
    const im = num(r[`${p}_intl_multiplier`]);
    return us === null || tf === null || im === null ? null : { usPerMin: us, tollFreeInPerMin: tf, intlMultiplier: im };
  };
  const standard = list('std');
  const alt = list('alt');
  const d = DEFAULT_CALL_PRICING;
  return {
    usPerMin: num(r.us_per_min) ?? d.usPerMin,
    tollFreeInPerMin: num(r.toll_free_in_per_min) ?? d.tollFreeInPerMin,
    intlMultiplier: num(r.intl_multiplier) ?? d.intlMultiplier,
    intlMinPerMin: num(r.intl_min_per_min) ?? d.intlMinPerMin,
    tollFreeInCostPerMin: num(r.toll_free_in_cost_per_min) ?? d.tollFreeInCostPerMin,
    ...(standard && alt ? { lists: { standard, alt } } : {}),
    ...(altFlagFromRow(r) === false ? { altEnabled: false } : {}),
  };
}

/** call_pricing.alt_enabled: false only when the column says so (absent/NULL = enabled). */
export function altFlagFromRow(r: Record<string, unknown> | null | undefined): boolean {
  const v = r?.alt_enabled;
  return !(v === false || v === 'false' || v === 'f');
}

/** When the alternate list applies: [startHour, endHour) in timeZone. */
export const ALT_WINDOW = { timeZone: 'America/New_York', startHour: 0, endHour: 8 } as const;

const altHourIn = new Intl.DateTimeFormat('en-US', { timeZone: ALT_WINDOW.timeZone, hour: 'numeric', hourCycle: 'h23' });

// The live on/off switch for the alternate list: call_pricing.alt_enabled (2026-12-01).
//   UPDATE call_pricing SET alt_enabled = false;   -- standard prices around the clock
// The ARI apps take it from the row (CallPricing.altEnabled, reloaded on call_pricing_notify); the
// API's plan/item prices (planAt/pricesAt) are synchronous, so each API process copies the column
// into this flag (api billing/alt-flag.ts, every 15 s, and on every billing tick).
let altFlag = true;
/** Sets this process's copy of call_pricing.alt_enabled. */
export function setAltPricingFlag(on: boolean): void {
  altFlag = on;
}

/** ALT_PRICING=off (tests) or call_pricing.alt_enabled=false disable the alternate list. */
export const altPricingEnabled = (): boolean => process.env.ALT_PRICING !== 'off' && altFlag;

/** True while the alternate list applies (never with ALT_PRICING=off). */
export function inAltWindow(now: Date = new Date()): boolean {
  if (!altPricingEnabled()) return false;
  const h = Number(altHourIn.format(now));
  return h >= ALT_WINDOW.startHour && h < ALT_WINDOW.endHour;
}

/** The list in force at `now`, from `lists` (the row's) or else CALL_PRICING. */
export const callPricingAt = (now: Date = new Date(), lists: CallPricingLists = CALL_PRICING): CallPricingSet =>
  inAltWindow(now) ? lists.alt : lists.standard;

/**
 * The prices for a leg that ended at `endedAt`: the list in effect at that moment, from the clock,
 * taken from the row's lists (`base.lists`, reloaded on every call_pricing change) or else
 * CALL_PRICING. The current columns follow the list only once a minute (billing scheduler), so a
 * leg ending just after a switch would otherwise be rated with the previous list. The other fields
 * come from `base` (the row). With ALT_PRICING=off, `base` unchanged. With the row's alt_enabled
 * false, the standard list at any hour (even while the current columns still hold the alternate
 * list, until the next billing tick rewrites them).
 */
export function callPricingForLeg(base: CallPricing, endedAt: Date): CallPricing {
  if (process.env.ALT_PRICING === 'off') return base;
  const lists = base.lists ?? CALL_PRICING;
  // !altPricingEnabled() here = this process's copy of the flag is off (API).
  if (base.altEnabled === false || !altPricingEnabled()) return { ...base, ...lists.standard };
  return { ...base, ...callPricingAt(endedAt, lists) };
}

export const PRICE_CEILINGS = {
  usPerMin: 0.06,
  tollFreeInPerMin: 0.06,
  intlMultiplier: 6,
  intlMinPerMin: 0.06,
};

/** Price per minute we charge for an international destination with vendor rate `vendorPerMin`. */
export function intlRetailPerMin(vendorPerMin: number, p: CallPricing): number {
  return roundMoney(Math.max(p.intlMinPerMin, vendorPerMin * p.intlMultiplier));
}

/** The course ceiling for an international destination (6x vendor rate, at least $0.06). */
export function intlCeilingPerMin(vendorPerMin: number): number {
  return Math.max(PRICE_CEILINGS.intlMinPerMin, vendorPerMin * PRICE_CEILINGS.intlMultiplier);
}

/**
 * How a leg is billed:
 *  internal     : extension to extension, voicemail, IVR. Free.
 *  incoming     : non-toll-free incoming. Free.
 *  toll_free_in : incoming on a toll-free number. Always per minute.
 *  us           : leg we place to a US number. Uses the plan's shared included minutes first.
 *  intl         : leg we place outside the US (incl. other +1 countries). Always per minute.
 */
export type ChargeClass = 'internal' | 'incoming' | 'toll_free_in' | 'us' | 'intl';

export interface LegToRate {
  chargeClass: ChargeClass;
  /** Answered seconds (vendors charge us per second of this). */
  answeredSec: number;
  /** Vendor rate deck price per minute (us/intl), or DIDWW toll-free cost (toll_free_in). */
  costPerMin: number;
}

export interface RatedLeg {
  billableSec: number;
  cost: number;
  charge: number;
  /** Included US seconds consumed by this leg. */
  includedSec: number;
}

/** Rate one leg. `includedRemainingSec` = plan US seconds still unused this period. */
export function rateLeg(leg: LegToRate, pricing: CallPricing, includedRemainingSec: number): RatedLeg {
  const answered = Math.max(0, Math.ceil(leg.answeredSec));
  if (answered === 0) return { billableSec: 0, cost: 0, charge: 0, includedSec: 0 };
  const billable = billableSeconds(answered);
  const cost = roundMoney((leg.costPerMin * answered) / 60);
  switch (leg.chargeClass) {
    case 'internal':
    case 'incoming':
      return { billableSec: billable, cost: 0, charge: 0, includedSec: 0 };
    case 'toll_free_in':
      return { billableSec: billable, cost, charge: roundMoney((billable * pricing.tollFreeInPerMin) / 60), includedSec: 0 };
    case 'us': {
      const included = Math.max(0, Math.min(billable, Math.floor(includedRemainingSec)));
      return { billableSec: billable, cost, charge: roundMoney(((billable - included) * pricing.usPerMin) / 60), includedSec: included };
    }
    case 'intl':
      return {
        billableSec: billable,
        cost,
        charge: roundMoney((billable * intlRetailPerMin(leg.costPerMin, pricing)) / 60),
        includedSec: 0,
      };
  }
}

/** Longest-prefix rate table (rate decks: "prefix, destination, price per minute; longest prefix wins"). */
export interface RateRow {
  prefix: string;
  destination: string;
  perMin: number;
}

export class PrefixTable {
  private readonly byPrefix = new Map<string, RateRow>();
  private maxLen = 0;

  constructor(rows: Iterable<RateRow>) {
    for (const r of rows) {
      const p = r.prefix.replace(/^\+/, '');
      if (!/^[0-9]+$/.test(p)) continue;
      this.byPrefix.set(p, { ...r, prefix: p });
      this.maxLen = Math.max(this.maxLen, p.length);
    }
  }

  get size(): number {
    return this.byPrefix.size;
  }

  /** Best (longest) matching row for an E.164 number (with or without '+'), or null. */
  match(number: string): RateRow | null {
    const digits = number.replace(/^\+/, '');
    for (let len = Math.min(this.maxLen, digits.length); len > 0; len--) {
      const row = this.byPrefix.get(digits.slice(0, len));
      if (row) return row;
    }
    return null;
  }
}

/** Parse a rate deck CSV ("prefix,destination,price"; header optional; quoted fields allowed). */
export function parseRateDeckCsv(text: string): RateRow[] {
  const rows: RateRow[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const cells = splitCsvLine(line);
    if (cells.length < 3) continue;
    const prefix = cells[0]!.replace(/^\+/, '').trim();
    const perMin = Number(cells[cells.length - 1]!.replace(/^\$/, ''));
    if (!/^[0-9]+$/.test(prefix) || !Number.isFinite(perMin)) continue; // header or junk
    rows.push({ prefix, destination: cells.slice(1, -1).join(',').trim(), perMin });
  }
  return rows;
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}
