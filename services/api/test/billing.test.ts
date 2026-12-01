import { randomUUID } from 'node:crypto';
import { billingPeriod, setAltPricingFlag, type Sql } from '@pbx/shared';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ACCESS_COOKIE } from '../src/auth.js';
import {
  CALL_PRICING,
  CEILINGS_CENTS,
  STANDARD_PLAN,
  STANDARD_PRICES,
  ALT_PLAN,
  ALT_PRICES,
  PLAN,
  PRICES,
  callPricingAt,
  inAltWindow,
  planAt,
  pricesAt,
  proratedCents,
  topUpCents,
} from '../src/billing/catalog.js';
import { listPriceCents } from '../src/billing/scheduler.js';
import { FakeStripe, build, connectTestDb } from './helpers.js';

// Signup card + first plan charge + extension limit (docs/billing-flows.md §1, §3).

describe('catalog', () => {
  it('every price is under the course ceilings (cards decline anything above), both lists', () => {
    for (const [plan, prices] of [[STANDARD_PLAN, STANDARD_PRICES], [ALT_PLAN, ALT_PRICES]] as const) {
      expect(plan.priceCents).toBeLessThanOrEqual(CEILINGS_CENTS.perIncludedExtension * plan.includedExtensions);
      expect(prices.extensionCents).toBeLessThanOrEqual(CEILINGS_CENTS.extension);
      expect(prices.localNumberCents).toBeLessThanOrEqual(CEILINGS_CENTS.localNumber);
      expect(prices.tollFreeNumberCents).toBeLessThanOrEqual(CEILINGS_CENTS.tollFreeNumber);
      expect(prices.intlCallingCents).toBeLessThanOrEqual(CEILINGS_CENTS.intlCalling);
      expect(prices.recordingCents).toBeLessThanOrEqual(CEILINGS_CENTS.recording);
    }
    expect(PLAN).toBe(STANDARD_PLAN);
    expect(PRICES).toBe(STANDARD_PRICES);
  });

  it('renewals are capped at the list price in force (listPriceCents)', () => {
    vi.stubEnv('ALT_PRICING', 'on');
    try {
      const inside = new Date('2026-11-23T07:00:00Z');
      const outside = new Date('2026-11-23T15:00:00Z');
      expect(listPriceCents('plan', null, inside)).toBe(ALT_PLAN.priceCents);
      expect(listPriceCents('plan', null, outside)).toBe(STANDARD_PLAN.priceCents);
      expect(listPriceCents('extension', null, outside)).toBe(STANDARD_PRICES.extensionCents);
      expect(listPriceCents('number', 'local', inside)).toBe(ALT_PRICES.localNumberCents);
      expect(listPriceCents('number', 'toll_free', outside)).toBe(STANDARD_PRICES.tollFreeNumberCents);
      expect(listPriceCents('recording', null, inside)).toBe(ALT_PRICES.recordingCents);
      expect(listPriceCents('something_else', null, inside)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Since 2026-11-27 numbers and add-ons cost the same on both lists.
  it('the alternate list is never worse than the standard list, and cheaper on the plan and per minute', () => {
    expect(ALT_PLAN.priceCents).toBeLessThan(STANDARD_PLAN.priceCents);
    expect(ALT_PLAN.includedExtensions).toBeGreaterThan(STANDARD_PLAN.includedExtensions);
    expect(ALT_PLAN.includedUsMinutes).toBeGreaterThanOrEqual(STANDARD_PLAN.includedUsMinutes);
    for (const k of Object.keys(STANDARD_PRICES) as (keyof typeof STANDARD_PRICES)[]) {
      expect(ALT_PRICES[k]).toBeLessThanOrEqual(STANDARD_PRICES[k]);
      expect(ALT_PRICES[k]).toBeGreaterThanOrEqual(0);
    }
    for (const k of Object.keys(CALL_PRICING.standard) as (keyof typeof CALL_PRICING.standard)[]) {
      expect(CALL_PRICING.alt[k]).toBeLessThan(CALL_PRICING.standard[k]);
    }
  });

  it('alternate list inside ALT_WINDOW (EST and EDT); none with ALT_PRICING=off', () => {
    vi.stubEnv('ALT_PRICING', 'on');
    try {
      // EST (UTC-5): 00:00 NY = 05:00Z, 08:00 NY = 13:00Z.
      expect(inAltWindow(new Date('2026-11-23T04:59:59Z'))).toBe(false);
      expect(inAltWindow(new Date('2026-11-23T05:00:00Z'))).toBe(true);
      expect(inAltWindow(new Date('2026-11-23T12:59:59Z'))).toBe(true);
      expect(inAltWindow(new Date('2026-11-23T13:00:00Z'))).toBe(false);
      // EDT (UTC-4): 00:00 NY = 04:00Z, 08:00 NY = 12:00Z.
      expect(inAltWindow(new Date('2026-07-01T04:00:00Z'))).toBe(true);
      expect(inAltWindow(new Date('2026-07-01T11:59:59Z'))).toBe(true);
      expect(inAltWindow(new Date('2026-07-01T12:00:00Z'))).toBe(false);
      const inside = new Date('2026-11-23T07:00:00Z');
      const outside = new Date('2026-11-23T15:00:00Z');
      expect(planAt(inside)).toBe(ALT_PLAN);
      expect(pricesAt(inside)).toBe(ALT_PRICES);
      expect(callPricingAt(inside)).toBe(CALL_PRICING.alt);
      expect(planAt(outside)).toBe(STANDARD_PLAN);
      expect(callPricingAt(outside)).toBe(CALL_PRICING.standard);
      vi.stubEnv('ALT_PRICING', 'off');
      expect(inAltWindow(inside)).toBe(false);
      expect(planAt(inside)).toBe(STANDARD_PLAN);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('call_pricing.alt_enabled=false: the standard list at night too (plan, items, renewals, per minute)', () => {
    vi.stubEnv('ALT_PRICING', 'on');
    const inside = new Date('2026-11-23T07:00:00Z'); // 02:00 New York
    try {
      expect(planAt(inside)).toBe(ALT_PLAN);
      setAltPricingFlag(false);
      expect(inAltWindow(inside)).toBe(false);
      expect(planAt(inside)).toBe(STANDARD_PLAN);
      expect(pricesAt(inside)).toBe(STANDARD_PRICES);
      expect(listPriceCents('extension', null, inside)).toBe(STANDARD_PRICES.extensionCents);
      expect(callPricingAt(inside)).toBe(CALL_PRICING.standard);
      setAltPricingFlag(true);
      expect(planAt(inside)).toBe(ALT_PLAN);
    } finally {
      setAltPricingFlag(true);
      vi.unstubAllEnvs();
    }
  });

  it('prorates linearly to the period end, never above the full price', () => {
    const start = new Date('2026-11-09T05:00:00Z');
    const end = new Date('2026-11-16T05:00:00Z');
    const p = { start, end };
    expect(proratedCents(1900, p, start)).toBe(1900);
    expect(proratedCents(1900, p, new Date('2026-11-12T17:00:00Z'))).toBe(950); // half way
    expect(proratedCents(1900, p, end)).toBe(0);
    expect(proratedCents(1900, p, new Date('2026-11-01T00:00:00Z'))).toBe(1900);
  });
});

describe('billing routes without a DB', () => {
  it('require login and the owner role', async () => {
    const app = await build();
    const staff = app.jwt.sign({ sub: randomUUID(), tid: randomUUID(), role: 'staff', typ: 'access' });
    for (const [method, url] of [
      ['GET', '/billing'],
      ['POST', '/billing/setup-intent'],
      ['POST', '/billing/card'],
    ] as const) {
      expect((await app.inject({ method, url, payload: {} })).statusCode, url).toBe(401);
      expect((await app.inject({ method, url, payload: {}, cookies: { [ACCESS_COOKIE]: staff } })).statusCode, url).toBe(403);
    }
  });
});

const db = await connectTestDb();

describe.skipIf(!db)('signup card, plan charge, extension limit (Postgres)', () => {
  const sql = db as Sql;
  const stripe = new FakeStripe();
  let app: FastifyInstance;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    app = await build({ sql, stripe });
  });
  afterAll(async () => {
    if (tenantIds.length) await sql`delete from tenants where id = any(${tenantIds}::uuid[])`;
    await sql.end({ timeout: 2 });
  });

  async function signup() {
    const email = `b-${randomUUID()}@example.test`;
    const account = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email, password: 'correct horse battery' },
    });
    expect(account.statusCode).toBe(201);
    const created = await app.inject({
      method: 'POST',
      url: '/businesses',
      cookies: { [ACCESS_COOKIE]: account.cookies.find((c) => c.name === ACCESS_COOKIE)!.value },
      payload: { name: 'Billing test', timezone: 'America/Los_Angeles' },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    tenantIds.push(body.tenantId);
    const cookies = { [ACCESS_COOKIE]: created.cookies.find((c) => c.name === ACCESS_COOKIE)!.value };
    const call = (method: 'GET' | 'POST', url: string, payload?: object): Promise<LightMyRequestResponse> =>
      app.inject({ method, url, payload, cookies });
    return { ...body, call };
  }
  const extension = (n: number) => ({ number: String(100 + n), name: `Ext ${n}` });

  it('signup -> Stripe.js saves the card -> POST /billing/card charges the prorated plan', async () => {
    const t = await signup();
    expect(t.cardSetup.clientSecret).toBe(`${t.cardSetup.setupIntentId}_secret`);

    const before = (await t.call('GET', '/billing')).json();
    expect(before).toMatchObject({ card: null, planPaidThrough: null, extensions: { used: 0, allowed: PLAN.includedExtensions } });
    const blocked = await t.call('POST', '/extensions', extension(1));
    expect(blocked.statusCode).toBe(402);
    expect(blocked.json().error).toBe('payment_required');

    stripe.completeSetup(t.cardSetup.setupIntentId);
    const charges = stripe.charges.length;
    const saved = await t.call('POST', '/billing/card', { setupIntentId: t.cardSetup.setupIntentId });
    expect(saved.statusCode).toBe(200);
    const [tenant] = await sql<{ createdAt: Date }[]>`select created_at from tenants where id = ${t.tenantId}`;
    const period = billingPeriod('America/Los_Angeles', tenant!.createdAt, new Date());
    expect(saved.json()).toMatchObject({
      card: { brand: 'visa', last4: '4242' },
      planPaidThrough: period.end.toISOString(),
      currentPeriod: { start: period.start.toISOString(), end: period.end.toISOString() },
    });
    // The prorated plan, then the first prepaid usage top-up (charged at signup).
    expect(stripe.charges.length).toBe(charges + 2);
    const charge = stripe.charges.at(-2)!;
    // Signed up today, so most of the first period is left: between 6/7 of the price and all of it.
    expect(charge.amountCents).toBeGreaterThan(Math.floor((PLAN.priceCents * 6) / 7));
    expect(charge.amountCents).toBeLessThanOrEqual(PLAN.priceCents);
    expect(stripe.charges.at(-1)!.amountCents).toBe(topUpCents(0));
    const payments = await sql`select purpose, amount_cents, status from payments where tenant_id = ${t.tenantId} order by purpose = 'topup', created_at`;
    expect(payments).toEqual([
      { purpose: 'plan', amountCents: charge.amountCents, status: 'succeeded' },
      { purpose: 'topup', amountCents: topUpCents(0), status: 'succeeded' },
    ]);
    expect(saved.json().credit).toMatchObject({ balanceCents: topUpCents(0), topUpCents: topUpCents(0) });
    // The plan is a recurring item, renewed by the billing scheduler.
    const items = await sql`select kind, price_cents, paid_through, removed_at from account_items where tenant_id = ${t.tenantId}`;
    expect(items).toEqual([{ kind: 'plan', priceCents: PLAN.priceCents, paidThrough: period.end, removedAt: null }]);

    // Retrying (lost response) charges nothing more (the credit is at the threshold).
    expect((await t.call('POST', '/billing/card', { setupIntentId: t.cardSetup.setupIntentId })).statusCode).toBe(200);
    expect(stripe.charges.length).toBe(charges + 2);

    // The plan's included extensions can be created; one more needs a purchased extension.
    const n = PLAN.includedExtensions;
    for (let i = 1; i <= n; i++) expect((await t.call('POST', '/extensions', extension(i))).statusCode).toBe(201);
    const over = await t.call('POST', '/extensions', extension(n + 1));
    expect(over.statusCode).toBe(409);
    expect(over.json().error).toBe('extension_limit');
    expect((await t.call('GET', '/billing')).json().extensions).toEqual({ used: n, allowed: n });

    // Replacing the card later: new setup, no plan charge (the plan is paid). The account now has
    // n extensions, so its top-up (and threshold) is topUpCents(n); a credit below that is topped up
    // with the new card, and only then.
    const setup = (await t.call('POST', '/billing/setup-intent')).json();
    expect(setup).toMatchObject({ publishableKey: 'pk_test_fake', stripeJsUrl: 'https://stripe.test/v3/' });
    stripe.completeSetup(setup.setupIntentId, { brand: 'mastercard', last4: '4444' });
    const replaced = await t.call('POST', '/billing/card', { setupIntentId: setup.setupIntentId });
    expect(replaced.json().card).toEqual({ brand: 'mastercard', last4: '4444' });
    const toppedUp = topUpCents(0) < topUpCents(n) ? 1 : 0;
    expect(stripe.charges.length).toBe(charges + 2 + toppedUp);
    if (toppedUp) expect(stripe.charges.at(-1)!.amountCents).toBe(topUpCents(n));
  });

  it('a declined plan charge is 402 and leaves the plan unpaid; another card then pays', async () => {
    const t = await signup();
    stripe.completeSetup(t.cardSetup.setupIntentId);
    stripe.declineWith = 'Your card was declined.';
    try {
      const res = await t.call('POST', '/billing/card', { setupIntentId: t.cardSetup.setupIntentId });
      expect(res.statusCode).toBe(402);
      expect(res.json()).toMatchObject({ error: 'payment_failed', message: expect.stringMatching(/Your card was declined/) });
    } finally {
      stripe.declineWith = null;
    }
    expect((await t.call('GET', '/billing')).json()).toMatchObject({ card: { last4: '4242' }, planPaidThrough: null });
    const [failed] = await sql`select status, failure_message from payments where tenant_id = ${t.tenantId}`;
    expect(failed).toEqual({ status: 'failed', failureMessage: 'Your card was declined.' });

    const setup = (await t.call('POST', '/billing/setup-intent')).json();
    stripe.completeSetup(setup.setupIntentId, { brand: 'visa', last4: '1881' });
    const paid = await t.call('POST', '/billing/card', { setupIntentId: setup.setupIntentId });
    expect(paid.statusCode).toBe(200);
    expect(paid.json().planPaidThrough).not.toBeNull();
    const rows = await sql`select purpose, status from payments where tenant_id = ${t.tenantId} order by purpose = 'topup', created_at`;
    // The declined plan, the plan on the new card, then the first prepaid top-up.
    expect(rows.map((r) => `${r.purpose}:${r.status}`)).toEqual(['plan:failed', 'plan:succeeded', 'topup:succeeded']);
  });

  it("refuses unconfirmed, unknown and other accounts' SetupIntents", async () => {
    const t = await signup();
    const other = await signup();
    const unconfirmed = await t.call('POST', '/billing/card', { setupIntentId: t.cardSetup.setupIntentId });
    expect(unconfirmed.statusCode).toBe(400);
    expect(unconfirmed.json().error).toBe('card_not_saved');
    stripe.completeSetup(other.cardSetup.setupIntentId);
    const foreign = await t.call('POST', '/billing/card', { setupIntentId: other.cardSetup.setupIntentId });
    expect(foreign.json()).toEqual({ error: 'invalid_request', message: 'setupIntentId: no such card setup for this account' });
    const unknown = await t.call('POST', '/billing/card', { setupIntentId: 'seti_nope' });
    expect(unknown.statusCode).toBe(400);
    expect((await t.call('GET', '/billing')).json().planPaidThrough).toBeNull();
  });

  it('signup still succeeds when the gateway is down; card setup can be started later', async () => {
    stripe.down = true;
    let t: Awaited<ReturnType<typeof signup>>;
    try {
      t = await signup();
      expect(t.cardSetup).toBeNull();
      const res = await t.call('POST', '/billing/setup-intent');
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toBe('payment_gateway_error');
    } finally {
      stripe.down = false;
    }
    expect((await t.call('POST', '/billing/setup-intent')).statusCode).toBe(201);
  });

  it('GET /billing/prices is public and shows the call_pricing per-minute prices', async () => {
    const res = await app.inject({ method: 'GET', url: '/billing/prices' });
    expect(res.statusCode).toBe(200);
    const [p] = await sql`select us_per_min from call_pricing`;
    expect(res.json()).toMatchObject({
      currency: 'usd',
      plan: { priceCents: PLAN.priceCents, includedExtensions: PLAN.includedExtensions },
      extensionCents: PRICES.extensionCents,
      perMinute: { usPerMin: Number(p!.usPerMin) },
    });
  });
});

describe.skipIf(!db)('per-minute rates by prefix (Postgres)', () => {
  // Own connection: the suite above ends the shared one.
  let sql: Sql;
  let app: FastifyInstance;
  // Prefixes no real deck uses (+882 is "international networks"), so parallel tests don't collide.
  const rows = [
    { vendor: 'intl', prefix: '8820', destination: 'Rates test network', per_min: 0.5 },
    { vendor: 'intl', prefix: '88201', destination: 'Rates test land', per_min: 0.002 },
    { vendor: 'intl', prefix: '88202', destination: 'Rates test island', per_min: 0.03 },
  ];
  let pricing: { usPerMin: number; intlMultiplier: number; intlMinPerMin: number };

  beforeAll(async () => {
    sql = (await connectTestDb())!;
    app = await build({ sql });
    await sql`insert into rate_decks ${sql(rows)} on conflict (vendor, prefix) do update set per_min = excluded.per_min`;
    const [p] = await sql<{ usPerMin: string; intlMultiplier: string; intlMinPerMin: string }[]>`
      select us_per_min, intl_multiplier, intl_min_per_min from call_pricing`;
    pricing = { usPerMin: Number(p!.usPerMin), intlMultiplier: Number(p!.intlMultiplier), intlMinPerMin: Number(p!.intlMinPerMin) };
  });
  afterAll(async () => {
    await sql`delete from rate_decks where vendor = 'intl' and prefix like '8820%'`;
    await sql.end({ timeout: 2 });
  });

  const retail = (vendorPerMin: number) => Math.round(Math.max(pricing.intlMinPerMin, vendorPerMin * pricing.intlMultiplier) * 1e6) / 1e6;
  const get = (url: string) => app.inject({ method: 'GET', url });

  it('lists the deck with our prices (public), filtered and paged by prefix', async () => {
    const res = await get('/billing/rates?region=intl&prefix=8820&limit=2');
    expect(res.statusCode).toBe(200);
    const page1 = res.json();
    expect(page1.items).toEqual([
      { prefix: '8820', destination: 'Rates test network', region: 'intl', perMin: retail(0.5) },
      { prefix: '88201', destination: 'Rates test land', region: 'intl', perMin: retail(0.002) },
    ]);
    expect(page1.nextCursor).toBe('88201');
    const page2 = (await get(`/billing/rates?region=intl&prefix=8820&limit=2&cursor=${page1.nextCursor}`)).json();
    expect(page2).toEqual({ items: [{ prefix: '88202', destination: 'Rates test island', region: 'intl', perMin: retail(0.03) }], nextCursor: null });
    const byName = (await get('/billing/rates?destination=test%20island')).json();
    expect(byName.items.map((r: { prefix: string }) => r.prefix)).toEqual(['88202']);
    // LIKE wildcards in the search text are literal.
    expect((await get('/billing/rates?destination=%25')).json().items).toEqual([]);
    expect((await get('/billing/rates?prefix=4x')).statusCode).toBe(400);
  });

  it('prices one number like the call path: longest prefix, US flat, Canada international', async () => {
    const land = (await get('/billing/rates/lookup?number=%2B882015551234')).json();
    expect(land).toEqual({
      number: '+882015551234', region: 'intl', prefix: '88201', destination: 'Rates test land', perMin: retail(0.002),
      usesIncludedMinutes: false, needsIntlCalling: true,
    });
    const viaZeroOneOne = (await get('/billing/rates/lookup?number=011882025551234')).json();
    expect(viaZeroOneOne).toMatchObject({ number: '+882025551234', prefix: '88202', perMin: retail(0.03) });

    const us = (await get('/billing/rates/lookup?number=(201)%20555-0100')).json();
    expect(us).toMatchObject({ number: '+12015550100', region: 'us', perMin: pricing.usPerMin, usesIncludedMinutes: true, needsIntlCalling: false });

    const canada = (await get('/billing/rates/lookup?number=4165550100')).json();
    expect(canada).toMatchObject({ number: '+14165550100', region: 'intl', needsIntlCalling: true });
    // No deck row for it here: the international minimum applies (same as the ARI app's rating).
    if (canada.prefix === null) expect(canada.perMin).toBe(pricing.intlMinPerMin);

    const bad = await get('/billing/rates/lookup?number=hello');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('invalid_request');
  });
});
