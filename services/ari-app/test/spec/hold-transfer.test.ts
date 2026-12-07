import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPLACES_ROUNDS } from '../../src/conversation.js';
import { Account, makeHarness, nextDid, sleep, startDb, until, type CdrRow, type Db } from '../harness/env.js';

// Course spec §3 "Hold and transfer (blind and attended) from desk phones and the softphone."
// §4 softphone: softphone-hold (toggle), softphone-transfer-blind, softphone-transfer-attended
// ("holds the call and calls the target"), softphone-transfer-complete.
// §5 "Every leg you place to an external number is charged ... (dialed, forwarded, simultaneous
// ring, transferred)."

let db: Db;
beforeAll(async () => {
  db = await startDb();
  await db.sql`insert into rate_decks (vendor, prefix, destination, per_min) values ('us', '1', 'US', 0.01)`;
});
afterAll(async () => db?.close());

/** A PSTN caller connected to extension 101 (agent). Returns the caller and agent channels. */
async function connectedCall(opts: { recordCalls?: boolean } = {}) {
  const h = makeHarness(db.sql);
  const a = await new Account(db.sql).create({ recordCalls: opts.recordCalls ?? false });
  await a.extension({ number: '101' });
  await a.extension({ number: '102' });
  const did = nextDid();
  await a.number(did, { type: 'extension', id: a.ext['101']!.id });
  h.ari.sip.set(a.ext['101']!.sip, { answerAfterMs: 5 });
  h.ari.sip.set(a.ext['102']!.sip, { answerAfterMs: 5 });
  const caller = h.ari.carrierCall(did, '+16315550000');
  const agent = await until(() => h.ari.peerOf(caller), 3000, 'connected');
  return { h, a, did, caller, agent };
}

describe('§3 Hold', () => {
  it('agent holds -> caller hears music on hold; resume -> music stops; transfer handling is ARI-only', async () => {
    const { h, caller, agent } = await connectedCall();
    expect(h.ari.channels.get(agent)!.vars['PJSIP_TRANSFER_HANDLING()']).toBe('ari-only');
    h.ari.hold(agent);
    await until(() => h.ari.channels.get(caller)!.moh, 2000, 'MOH on');
    h.ari.unhold(agent);
    await until(() => !h.ari.channels.get(caller)!.moh, 2000, 'MOH off');
    h.ari.remoteHangup(caller);
    await h.settle();
  });

  // Hussain Notary 2026-11-17 08:10 UTC ("extension 103 heard nothing", "no_audio at a phone that
  // takes PCMU"): the caller pressed 3 in the IVR and put the call on hold while 103 was ringing.
  // The hold came before the bridge existed, so 103 answered into silence (no MOH, and a held
  // caller sends nothing). docs/incidents/2026-11-17-hold-before-answer.md
  it('caller holds while the extension rings (IVR) -> the extension answers into music on hold', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '103' });
    const menu = await a.ivr({ options: { '3': { type: 'extension', id: a.ext['103']!.id } } });
    const did = nextDid();
    await a.number(did, { type: 'ivr_menu', id: menu });
    h.ari.sip.set(a.ext['103']!.sip, { answerAfterMs: 100 });
    const caller = h.ari.carrierCall(did, '+16315550155');
    await until(() => h.ari.channels.get(caller)?.answered, 2000, 'IVR answered');
    h.ari.dtmf(caller, '3');
    await until(() => h.ari.legsTo(a.ext['103']!.sip)[0], 2000, 'rings 103');
    h.ari.hold(caller);
    const agent = await until(() => h.ari.peerOf(caller), 3000, '103 connected');
    await until(() => h.ari.channels.get(agent)!.moh, 2000, 'MOH to 103');
    h.ari.unhold(caller);
    await until(() => !h.ari.channels.get(agent)!.moh, 2000, 'MOH off after resume');
    h.ari.remoteHangup(caller);
    await h.settle();
  });

  it('caller holds and resumes before the extension answers -> no MOH', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '101' });
    const did = nextDid();
    await a.number(did, { type: 'extension', id: a.ext['101']!.id });
    h.ari.sip.set(a.ext['101']!.sip, { answerAfterMs: 100 });
    const caller = h.ari.carrierCall(did, '+16315550156');
    await until(() => h.ari.legsTo(a.ext['101']!.sip)[0], 2000, 'rings 101');
    h.ari.hold(caller);
    h.ari.unhold(caller);
    const agent = await until(() => h.ari.peerOf(caller), 3000, '101 connected');
    await new Promise((r) => setTimeout(r, 100));
    expect(h.ari.channels.get(agent)!.moh).toBe(false);
    h.ari.remoteHangup(caller);
    await h.settle();
  });

  it('caller holds while a blind-transfer target rings -> the target answers into music on hold', async () => {
    // The 02:53 UTC call the same day: 102 blind-transferred to 153, the caller held during the ring.
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '102' });
    await a.extension({ number: '153' });
    const did = nextDid();
    await a.number(did, { type: 'extension', id: a.ext['102']!.id });
    h.ari.sip.set(a.ext['102']!.sip, { answerAfterMs: 5 });
    h.ari.sip.set(a.ext['153']!.sip, { answerAfterMs: 100 });
    const caller = h.ari.carrierCall(did, '+16315550348');
    const agent = await until(() => h.ari.peerOf(caller), 3000, '102 connected');
    h.ari.referBlind(agent, '153');
    const leg153 = await until(() => h.ari.legsTo(a.ext['153']!.sip)[0], 2000, 'rings 153');
    h.ari.hold(caller);
    await until(() => h.ari.peerOf(caller) === leg153.id, 3000, '153 connected');
    await until(() => h.ari.channels.get(leg153.id)!.moh, 2000, 'MOH to 153');
    h.ari.remoteHangup(caller);
    await h.settle();
  });

  it('a phone that placed an outgoing call can hold too (MOH to the PSTN party)', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.number(nextDid(), null);
    await a.extension({ number: '101' });
    h.ari.external.set('+12015550123', { answerAfterMs: 5 });
    const ph = h.ari.deviceCall(a.ext['101']!.sip, '2015550123');
    const vendor = await until(() => h.ari.peerOf(ph));
    h.ari.hold(ph);
    await until(() => h.ari.channels.get(vendor)!.moh);
    h.ari.remoteHangup(ph);
    await h.settle();
  });

  it('recording keeps running while held (recorded call)', async () => {
    const { h, caller, agent } = await connectedCall({ recordCalls: true });
    await until(() => h.ari.recordings.size === 2, 2000, 'both parts started');
    h.ari.hold(agent);
    await until(() => h.ari.channels.get(caller)!.moh);
    expect(h.ari.recordings.size).toBe(2);
    h.ari.remoteHangup(caller);
    await h.settle();
    expect(h.uploads.begun.find((u) => u.kind === 'recording')).toBeTruthy();
  });
});

// 2026-11-25: Asterisk aborted (heap corruption in softmix, ast_slinfactory_feed) on a recorded
// call: a bridge recording adds a Recorder member, and a 3-member bridge mixes with softmix.
// Recordings now come from one snoop channel per party (2026-11-26); the bridge keeps exactly 2 members.
describe('§3 Call recording (add-on) without a mixing bridge', () => {
  it('records what each party says (one snoop each, parts -a/-b), never adds a member to the bridge, files it at hangup', async () => {
    const { h, caller } = await connectedCall({ recordCalls: true });
    await until(() => h.ari.recordings.size === 2, 2000, 'both parts started');
    const callee = h.ari.peerOf(caller)!;
    expect(h.ari.snoops.map((s) => [s.channelId, s.spy])).toEqual([[caller, 'in'], [callee, 'in']]);
    const rec = h.uploads.begun.find((u) => u.kind === 'recording')!;
    expect(h.ari.channelRecordStarts).toEqual([
      { name: `${rec.name}-a`, channelId: h.ari.snoops[0]!.snoopId, beep: false, ifExists: 'overwrite' },
      { name: `${rec.name}-b`, channelId: h.ari.snoops[1]!.snoopId, beep: false, ifExists: 'overwrite' },
    ]);
    for (const members of h.ari.bridges.values()) expect(members.size).toBeLessThanOrEqual(2);
    h.ari.remoteHangup(caller);
    await h.settle();
    expect(h.uploads.finished).toEqual([rec.name]);
    for (const s of h.ari.snoops) expect(h.ari.channels.has(s.snoopId)).toBe(false);
    expect(h.ctx.bus.size).toBe(0);
  });

  it('attended transfer: the part of the phone that leaves continues on the party that joins (same file)', async () => {
    const { h, a, caller: b } = await connectedCall({ recordCalls: true });
    const out = h.ari.deviceCall(a.ext['101']!.sip, '102');
    const leg102 = await until(() => h.ari.peerOf(out), 2000, '102 connected');
    const outRec = await until(() => h.ari.channelRecordStarts.find((r) => h.ari.snoops.find((s) => s.snoopId === r.channelId)?.channelId === out), 2000, 'call 2 recorded');
    const a1 = await until(() => h.ari.peerOf(b));
    h.ari.referAttended(out, a1);
    await until(() => h.ari.peerOf(leg102) === b, 2000, '102 joined with B');
    const moved = await until(
      () => h.ari.channelRecordStarts.find((r) => r.name === outRec.name && r.ifExists === 'append'),
      2000,
      'part moved',
    );
    // out's part now records B (who joined); leg102's part is untouched.
    expect(h.ari.snoops.find((s) => s.snoopId === moved.channelId)!.channelId).toBe(b);
    expect(h.ari.recordings.get(outRec.name)?.target).toBe(moved.channelId);
    const other = outRec.name.endsWith('-a') ? outRec.name.replace(/-a$/, '-b') : outRec.name.replace(/-b$/, '-a');
    expect(h.ari.snoops.find((s) => s.snoopId === h.ari.recordings.get(other)?.target)?.channelId).toBe(leg102);
    for (const members of h.ari.bridges.values()) expect(members.size).toBeLessThanOrEqual(2);
    h.ari.remoteHangup(leg102);
    await until(() => !h.ari.channels.has(b));
    await h.settle();
    const base = outRec.name.replace(/-[ab]$/, '');
    expect(h.uploads.finished.filter((n) => n === base)).toHaveLength(1);
    expect(h.ctx.bus.size).toBe(0);
  });

  // 2026-12-03: the recording started at the bridge, 10-20 s after we answered (IVR + ringing), so it
  // was that much shorter than the call it belongs to.
  it('starts as the call is answered: the time from our answer to the bridge is its lead-in', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create({ recordCalls: true });
    await a.extension({ number: '103' });
    const menu = await a.ivr({ options: { '3': { type: 'extension', id: a.ext['103']!.id } } });
    const did = nextDid();
    await a.number(did, { type: 'ivr_menu', id: menu });
    h.ari.sip.set(a.ext['103']!.sip, { answerAfterMs: 120 }); // < 20 s ring at TIME_SCALE 0.01
    const caller = h.ari.carrierCall(did, '+16315550156');
    await until(() => h.ari.channels.get(caller)?.answered, 2000, 'IVR answered');
    h.ari.dtmf(caller, '3');
    await until(() => h.ari.peerOf(caller), 3000, '103 connected');
    const rec = await until(() => h.uploads.begun.find((u) => u.kind === 'recording'), 2000, 'recording');
    expect(rec.leadMs).toBeGreaterThanOrEqual(100);
    expect(rec.leadMs).toBeLessThan(3000);
    h.ari.remoteHangup(caller);
    await h.settle();

    // Straight to the extension: we answer at the bridge, so (almost) no lead-in.
    const { h: h2 } = await connectedCall({ recordCalls: true });
    const rec2 = await until(() => h2.uploads.begun.find((u) => u.kind === 'recording'), 2000, 'recording 2');
    expect(rec2.leadMs).toBeLessThan(50);
  });

  it('a snoop that never enters Stasis: the call goes on unrecorded, nothing left behind', async () => {
    const h0 = makeHarness(db.sql);
    h0.ari.snoop = async () => {
      throw new Error('snoop refused');
    };
    const a = await new Account(db.sql).create({ recordCalls: true });
    await a.extension({ number: '101' });
    const did = nextDid();
    await a.number(did, { type: 'extension', id: a.ext['101']!.id });
    h0.ari.sip.set(a.ext['101']!.sip, { answerAfterMs: 5 });
    const caller = h0.ari.carrierCall(did, '+16315550001');
    await until(() => h0.ari.peerOf(caller), 3000, 'connected');
    h0.ari.remoteHangup(caller);
    await h0.settle();
    expect(h0.uploads.finished).toHaveLength(0);
    expect(h0.ctx.bus.size).toBe(0);
  });
});

describe('§3 Blind transfer', () => {
  it('to another extension: the transferring phone drops, the caller rings 102 and is connected', async () => {
    const { h, a, caller, agent } = await connectedCall();
    h.ari.referBlind(agent, '102');
    const leg102 = await until(() => h.ari.legsTo(a.ext['102']!.sip)[0], 2000, 'rings 102');
    await until(() => h.ari.peerOf(caller) === leg102.id, 2000, 'caller bridged to 102');
    expect(h.ari.transferProgressLog).toContainEqual({ channelId: agent, state: 'channel_answered' });
    expect(h.ari.channels.has(agent)).toBe(false);
    h.ari.remoteHangup(caller);
    await h.settle();
    // The main row keeps who answered first; 102 has its own row from the transfer (§5 below).
    const rows = await a.cdrs();
    expect(rows[0]).toMatchObject({ outcome: 'answered', toExtension: '101', parentId: null });
    expect(rows[1]).toMatchObject({ outcome: 'answered', toExtension: '102', parentId: rows[0]!.id });
  });

  it('to an external number: charged as its own outgoing leg', async () => {
    const { h, a, caller, agent, did } = await connectedCall();
    h.ari.external.set('+12015553333', { answerAfterMs: 5 });
    h.ari.referBlind(agent, '2015553333');
    const ext = await until(() => h.ari.legsTo('+12015553333')[0]);
    expect(ext.callerId).toBe(did);
    await until(() => h.ari.peerOf(caller) === ext.id);
    h.ari.remoteHangup(ext.id);
    await h.settle();
    const rows = await a.cdrs();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ direction: 'outgoing', toNumber: '+12015553333', outcome: 'answered', vendor: 'us' });
  });

  it("to an extension that forwards always to the caller's own number: that extension rings", async () => {
    // Live 2026-11-15 (Zhang Animal Hospital): "extension 111 never rang after the transfer". 111
    // forwarded always to the caller's number, so the caller was connected to itself.
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '101' });
    await a.extension({ number: '111', forwardAlways: { type: 'external', number: '+16315550132' } });
    const did = nextDid();
    await a.number(did, { type: 'extension', id: a.ext['101']!.id });
    h.ari.sip.set(a.ext['101']!.sip, { answerAfterMs: 5 });
    h.ari.sip.set(a.ext['111']!.sip, { answerAfterMs: 5 });
    h.ari.external.set('+16315550132', { answerAfterMs: 5 });
    const caller = h.ari.carrierCall(did, '+16315550132');
    const agent = await until(() => h.ari.peerOf(caller), 3000, 'connected');
    h.ari.referBlind(agent, '111');
    const leg111 = await until(() => h.ari.legsTo(a.ext['111']!.sip)[0], 2000, 'rings 111');
    await until(() => h.ari.peerOf(caller) === leg111.id, 2000, 'caller bridged to 111');
    expect(h.ari.legsTo('+16315550132')).toHaveLength(0);
    h.ari.remoteHangup(caller);
    await h.settle();
  });

  it('to an extension that forwards always to another number: that extension rings, no outside leg', async () => {
    // Live 2026-11-15 (Zhang Animal Hospital): "extension 109 never rang after the transfer
    // (REFER 202)". 109 forwards always to +16315550132; the caller was +16315550122.
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '103' });
    await a.extension({ number: '109', forwardAlways: { type: 'external', number: '+16315550132' } });
    const did = nextDid();
    await a.number(did, { type: 'extension', id: a.ext['103']!.id });
    h.ari.sip.set(a.ext['103']!.sip, { answerAfterMs: 5 });
    h.ari.sip.set(a.ext['109']!.sip, { answerAfterMs: 5 });
    h.ari.external.set('+16315550132', { answerAfterMs: 5 });
    const caller = h.ari.carrierCall(did, '+16315550122');
    const agent = await until(() => h.ari.peerOf(caller), 3000, 'connected');
    h.ari.referBlind(agent, '109');
    const leg109 = await until(() => h.ari.legsTo(a.ext['109']!.sip)[0], 2000, 'rings 109');
    await until(() => h.ari.peerOf(caller) === leg109.id, 2000, 'caller bridged to 109');
    expect(h.ari.legsTo('+16315550132')).toHaveLength(0);
    h.ari.remoteHangup(caller);
    await h.settle();
    const rows = await a.cdrs();
    expect(rows).toHaveLength(2); // main + transfer leg; no charged leg to the forward number
    expect(rows.filter((r) => r.direction === 'outgoing')).toHaveLength(0);
    expect(rows[0]).toMatchObject({ outcome: 'answered', toExtension: '103' });
    expect(rows[1]).toMatchObject({ outcome: 'answered', toExtension: '109', charge: '0.000000' });
  });

  it('target does not answer -> the caller goes to the target extension’s voicemail', async () => {
    const { h, a, caller, agent } = await connectedCall();
    h.ari.sip.set(a.ext['102']!.sip, { failCause: 20 });
    h.ari.referBlind(agent, '102');
    await until(() => h.uploads.begun.find((u) => u.mailboxId === a.ext['102']!.mailboxId));
    h.ari.remoteHangup(caller);
    await h.settle();
  });

  it('the phone that placed an outgoing call transfers it: the PSTN party is routed on', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.number(nextDid(), null);
    await a.extension({ number: '101' });
    await a.extension({ number: '102' });
    h.ari.external.set('+12015550123', { answerAfterMs: 5 });
    h.ari.sip.set(a.ext['102']!.sip, { answerAfterMs: 5 });
    const ph = h.ari.deviceCall(a.ext['101']!.sip, '2015550123');
    const vendor = await until(() => h.ari.peerOf(ph));
    h.ari.referBlind(ph, '102');
    const leg = await until(() => h.ari.legsTo(a.ext['102']!.sip)[0]);
    await until(() => h.ari.peerOf(vendor) === leg.id);
    h.ari.remoteHangup(vendor);
    await h.settle();
    // The outgoing (vendor) leg is billed until the PSTN party actually hung up.
    const [main] = await a.cdrs();
    expect(main).toMatchObject({ direction: 'outgoing', outcome: 'answered' });
  });
});

describe('§3 Attended transfer', () => {
  it('agent holds the caller, calls 102 (consult), completes: caller <-> 102, both agent legs drop', async () => {
    const { h, a, caller, agent } = await connectedCall();
    // softphone-transfer-attended: hold + call the target
    h.ari.hold(agent);
    await until(() => h.ari.channels.get(caller)!.moh);
    const consult = h.ari.deviceCall(a.ext['101']!.sip, '102');
    const target = await until(() => h.ari.peerOf(consult), 2000, 'consult connected');
    // What the target finds when it joins: never the transferring phone, never hold music
    // (live 2026-11-24: "225 heard the transferring extension for 3.0 s").
    const add = h.ari.addToBridge.bind(h.ari);
    let onJoin: { members: string[]; callerMoh: boolean } | null = null;
    h.ari.addToBridge = async (bridgeId: string, ids: string[]) => {
      if (ids.includes(target)) onJoin = { members: [...(h.ari.bridges.get(bridgeId) ?? [])], callerMoh: h.ari.channels.get(caller)!.moh };
      return add(bridgeId, ids);
    };
    // softphone-transfer-complete: REFER on the first call, Replaces = the consult call
    h.ari.referAttended(agent, consult);
    await until(() => h.ari.peerOf(caller) === target, 2000, 'caller joined with 102');
    expect(onJoin).toEqual({ members: [caller], callerMoh: false });
    expect(h.ari.channels.get(caller)!.moh).toBe(false);
    await until(() => !h.ari.channels.has(agent) && !h.ari.channels.has(consult), 2000, 'agent legs dropped');
    expect(h.ari.transferProgressLog).toContainEqual({ channelId: agent, state: 'channel_answered' });
    // The joined call keeps working: 102 hangs up -> caller is hung up too, everything ends.
    h.ari.remoteHangup(target);
    await until(() => !h.ari.channels.has(caller));
    await h.settle();
    const rows = await a.cdrs();
    expect(rows.filter((r) => r.direction === 'incoming')).toHaveLength(1);
    // The consult call (101 -> 102, its own call) + the incoming call's transfer leg to 102.
    expect(rows.filter((r) => r.direction === 'internal')).toHaveLength(2);
    expect(h.ctx.conversations.size).toBe(0);
    expect(h.ctx.bus.size).toBe(0); // no leaked subscriptions
  });

  // All 10 Asterisk cores 2026-11-30..12-01: Asterisk's transfer-progress notify (ari_notify) reads
  // the Replaces dialog's channel (the phone's consult leg) without a reference, and it runs AFTER
  // the transfer_progress POST returns. We hung that leg up meanwhile; Asterisk locked the freed
  // channel and the heap was corrupted. Now the consult leg and the transferring leg are hung up
  // only once Asterisk has published that notify (ChannelTransfer state channel_answered).
  async function attendedTransfer(notifyMs: number | null) {
    const { h, a, caller, agent } = await connectedCall();
    h.ari.transferNotifyMs = notifyMs;
    h.ari.hold(agent);
    await until(() => h.ari.channels.get(caller)!.moh);
    const consult = h.ari.deviceCall(a.ext['101']!.sip, '102');
    const target = await until(() => h.ari.peerOf(consult), 2000, 'consult connected');
    h.ari.referAttended(agent, consult);
    await until(() => h.ari.peerOf(caller) === target, 2000, 'caller joined with 102');
    await until(() => !h.ari.channels.has(consult) && !h.ari.channels.has(agent), 2000, 'agent legs dropped');
    return { h, caller, agent, consult, target, t: h.ari.transferTimeline };
  }
  async function finish(h: Awaited<ReturnType<typeof attendedTransfer>>['h'], target: string, caller: string) {
    h.ari.remoteHangup(target);
    await until(() => !h.ari.channels.has(caller));
    await h.settle();
    expect(h.ctx.conversations.size).toBe(0);
    expect(h.ctx.bus.size).toBe(0);
  }

  it('attended transfer: the consult and transferring legs are hung up only after Asterisk published the progress notify', async () => {
    const { h, caller, agent, consult, target, t } = await attendedTransfer(2);
    const n = t.indexOf(`notify:${agent}:channel_answered`);
    expect(n).toBeGreaterThanOrEqual(0);
    expect(t.indexOf(`hangup:${consult}`)).toBeGreaterThan(n);
    expect(t.indexOf(`hangup:${agent}`)).toBeGreaterThan(n);
    await finish(h, target, caller);
  });

  it('attended transfer: a slow notify (busy serializer) is waited for, not a fixed delay', async () => {
    // 20 ms here = 2 s of call-flow time (TIME_SCALE 0.01): longer than the fixed 1 s grace this
    // replaced, still inside the 3 s cap (TRANSFER_NOTIFY_WAIT_SEC).
    const { h, caller, agent, consult, target, t } = await attendedTransfer(20);
    const n = t.indexOf(`notify:${agent}:channel_answered`);
    expect(n).toBeGreaterThanOrEqual(0);
    expect(t.indexOf(`hangup:${consult}`)).toBeGreaterThan(n);
    await finish(h, target, caller);
  });

  it('attended transfer: no notify from Asterisk -> the legs are still hung up (after the wait cap)', async () => {
    const { h, caller, target, t, consult } = await attendedTransfer(null);
    expect(t.some((x) => x.startsWith('notify:'))).toBe(false);
    expect(t).toContain(`hangup:${consult}`);
    expect(h.logs.some((l) => String(l.msg).includes('no transfer progress notify'))).toBe(true);
    await finish(h, target, caller);
  });

  // Live 2026-11-30 (Sullivan Brewing, 15:16 UTC): the caller's call was on pbx-5, 111's consult
  // call to 103 on pbx-6 (pbx-5 full, 503 failover). The REFER was treated as blind: 103 rang
  // again while still talking to 111 ("heard the transferring extension, 0.0 s of the caller").
  // Now this node sends an INVITE with the REFER's Replaces (Kamailio finds the node that has the
  // consult call) and bridges the caller with the leg that answers.
  it('consult call on another pbx node: INVITE with Replaces joins it, the caller is connected through it', async () => {
    const { h, a, did, caller, agent } = await connectedCall();
    h.ari.sip.set('pbx-replaces', { answerAfterMs: 5 });
    h.ari.hold(agent);
    await until(() => h.ari.channels.get(caller)!.moh);
    const before = h.ari.legsTo(a.ext['102']!.sip).length;
    h.ari.referAttendedRemote(agent, '102', 'consult-on-pbx6@phone');
    const leg = await until(() => h.ari.legsTo('pbx-replaces')[0], 2000, 'INVITE with Replaces');
    const sent = h.ari.originates.find((o) => o.channelId === leg.id)!;
    expect(sent.endpoint).toBe('PJSIP/pbx-replaces@edge-a');
    expect(sent.variables?.['PJSIP_HEADER(add,Replaces)']).toBe('consult-on-pbx6@phone;to-tag=tt1;from-tag=ft1');
    await until(() => h.ari.peerOf(caller) === leg.id, 2000, 'caller bridged with the Replaces leg');
    expect(h.ari.channels.get(caller)!.moh).toBe(false);
    await until(() => !h.ari.channels.has(agent), 2000, 'transferring phone dropped');
    expect(h.ari.transferProgressLog).toContainEqual({ channelId: agent, state: 'channel_answered' });
    expect(h.ari.legsTo(a.ext['102']!.sip)).toHaveLength(before); // 102 is not rung again
    await sleep(20);
    h.ari.remoteHangup(leg.id); // 102 hangs up on the other node
    await until(() => !h.ari.channels.has(caller));
    await h.settle();
    const rows = await a.cdrs();
    expect(rows.map((r) => [r.parentId === null, r.direction, r.toExtension, r.outcome])).toEqual([
      [true, 'incoming', '101', 'answered'],
      [false, 'internal', '102', 'answered'],
    ]);
    expect(rows[0]!.did).toBe(did);
    expect(h.ctx.conversations.size).toBe(0);
    expect(h.ctx.bus.size).toBe(0);
  });

  // Live 2026-12-07 (round-robin dispatch, 18 pbx nodes): each INVITE with Replaces reaches only 12
  // nodes (tm max_branches) from a round-robin start, and ~1 in 3 attempts missed the consult call;
  // one attempt per edge declined 11 % of cross-node attended transfers ("extension N heard nothing
  // after the transfer"). Fast failures are retried for up to REPLACES_ROUNDS rounds over the edges.
  it('INVITE with Replaces not taken on the first attempts (node out of reach): retried, the caller joins the consult call', async () => {
    const { h, a, caller, agent } = await connectedCall();
    h.ari.sip.set('pbx-replaces', { failFirst: 3, answerAfterMs: 5 });
    h.ari.hold(agent);
    await until(() => h.ari.channels.get(caller)!.moh);
    const before = h.ari.legsTo(a.ext['102']!.sip).length;
    h.ari.referAttendedRemote(agent, '102', 'consult-on-pbx15@phone');
    await until(() => h.ari.originates.filter((o) => o.endpoint.includes('pbx-replaces')).length === 4, 2000, 'fourth INVITE with Replaces');
    const sent = h.ari.originates.filter((o) => o.endpoint.includes('pbx-replaces'));
    // edge-a, edge-b, edge-a, edge-b: alternating trunks, the same Replaces each time
    const trunks = h.ctx.cfg.TRUNKS;
    expect(sent.map((o) => o.endpoint)).toEqual([0, 1, 2, 3].map((i) => `PJSIP/pbx-replaces@${trunks[i % trunks.length]}`));
    expect(new Set(sent.map((o) => o.variables?.['PJSIP_HEADER(add,Replaces)']))).toEqual(
      new Set(['consult-on-pbx15@phone;to-tag=tt1;from-tag=ft1']),
    );
    const leg = sent[3]!.channelId!;
    await until(() => h.ari.peerOf(caller) === leg, 2000, 'caller bridged with the Replaces leg');
    await until(() => !h.ari.channels.has(agent), 2000, 'transferring phone dropped');
    expect(h.ari.transferProgressLog).toContainEqual({ channelId: agent, state: 'channel_answered' });
    expect(h.ari.transferProgressLog).not.toContainEqual({ channelId: agent, state: 'channel_declined' });
    expect(h.ari.legsTo(a.ext['102']!.sip)).toHaveLength(before);
    expect(h.logs.filter((l) => l.msg === 'INVITE with Replaces not taken')).toHaveLength(3);
    await sleep(20);
    h.ari.remoteHangup(leg);
    await until(() => !h.ari.channels.has(caller));
    await h.settle();
    expect(h.ctx.conversations.size).toBe(0);
    expect(h.ctx.bus.size).toBe(0);
  });

  it('INVITE with Replaces fails fast on every attempt: REPLACES_ROUNDS rounds over the edges, then declined', async () => {
    const { h, a, caller, agent } = await connectedCall();
    h.ari.sip.set('pbx-replaces', { failFirst: 100 });
    h.ari.hold(agent);
    await until(() => h.ari.channels.get(caller)!.moh);
    const before = h.ari.legsTo(a.ext['102']!.sip).length;
    h.ari.referAttendedRemote(agent, '102');
    await until(() => h.ari.transferProgressLog.some((p) => p.channelId === agent), 2000, 'transfer declined');
    expect(h.ari.transferProgressLog).toContainEqual({ channelId: agent, state: 'channel_declined' });
    expect(h.ari.originates.filter((o) => o.endpoint.includes('pbx-replaces'))).toHaveLength(REPLACES_ROUNDS * h.ctx.cfg.TRUNKS.length);
    expect(h.ari.legsTo(a.ext['102']!.sip)).toHaveLength(before);
    expect(h.ari.peerOf(caller)).toBe(agent);
    expect(h.ari.channels.get(caller)!.moh).toBe(true);
    h.ari.unhold(agent);
    await until(() => !h.ari.channels.get(caller)!.moh);
    h.ari.remoteHangup(caller);
    await until(() => !h.ari.channels.has(agent));
    await h.settle();
    expect(h.ctx.conversations.size).toBe(0);
    expect(h.ctx.bus.size).toBe(0);
  });

  it('the node that has the consult call: the Replaces leg takes the transferring phone\'s place', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '111' });
    await a.extension({ number: '103' });
    await a.number(nextDid(), null);
    h.ari.sip.set(a.ext['103']!.sip, { answerAfterMs: 5 });
    // 111's consult call to 103 (111 holds a caller on another node).
    const consult = h.ari.deviceCall(a.ext['111']!.sip, '103');
    const target = await until(() => h.ari.peerOf(consult), 2000, 'consult connected');
    const joined = h.ari.inviteReplaces(consult);
    await until(() => !h.ari.channels.has(consult), 2000, "111's consult leg hung up");
    expect(h.ari.peerOf(target)).toBe(joined);
    expect(h.ctx.conversations.get(joined)).toBeDefined();
    expect(h.ari.channels.get(joined)!.vars['PJSIP_TRANSFER_HANDLING()']).toBe('ari-only');
    // The joined call lasts until a party hangs up: the caller (through the other node) leaves.
    await sleep(20);
    expect(h.ari.channels.has(target)).toBe(true);
    h.ari.remoteHangup(joined);
    await until(() => !h.ari.channels.has(target), 2000, '103 hung up with the caller');
    await h.settle();
    const rows = await a.cdrs();
    expect(rows.map((r) => [r.direction, r.fromExtension, r.toExtension, r.outcome])).toEqual([['internal', '111', '103', 'answered']]);
    expect(h.ctx.conversations.size).toBe(0);
    expect(h.ctx.bus.size).toBe(0);
  });

  it('a Replaces leg for a channel in no call is hung up', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '111' });
    await a.number(nextDid(), null);
    const ringing = h.ari.deviceCall(a.ext['111']!.sip, '999999'); // not bridged
    const joined = h.ari.inviteReplaces(ringing);
    await until(() => h.ari.hangups.some((x) => x.channelId === joined), 2000, 'stray Replaces leg hung up');
    h.ari.remoteHangup(ringing);
    await h.settle();
  });

  it('consult call on another pbx node and no node takes the INVITE with Replaces: the REFER is declined, nobody is rung again, the caller stays held', async () => {
    // Fallback (PR #190): the INVITE with Replaces gets no answer (nothing scripted for it here).
    const { h, a, caller, agent } = await connectedCall();
    h.ari.hold(agent);
    await until(() => h.ari.channels.get(caller)!.moh);
    const before = h.ari.legsTo(a.ext['102']!.sip).length;
    h.ari.referAttendedRemote(agent, '102');
    await until(() => h.ari.transferProgressLog.some((p) => p.channelId === agent), 2000, 'transfer answered');
    expect(h.ari.transferProgressLog).toContainEqual({ channelId: agent, state: 'channel_declined' });
    await sleep(100); // a blind fallback would have originated toward 102 by now
    expect(h.ari.legsTo(a.ext['102']!.sip)).toHaveLength(before);
    // Our channel_declined came back as ChannelTransfer(state channel_declined): not a second REFER
    // (it used to start another INVITE with Replaces and decline again).
    // One attempt per edge trunk (edge-a, edge-b) for the one REFER, not a second round.
    expect(h.ari.originates.filter((o) => o.endpoint.includes('pbx-replaces'))).toHaveLength(h.ctx.cfg.TRUNKS.length);
    expect(h.ari.transferProgressLog.filter((p) => p.channelId === agent)).toHaveLength(1);
    expect(h.ari.peerOf(caller)).toBe(agent);
    expect(h.ari.channels.get(caller)!.moh).toBe(true);
    // The phone resumes the caller and the call goes on as before.
    h.ari.unhold(agent);
    await until(() => !h.ari.channels.get(caller)!.moh);
    h.ari.remoteHangup(caller);
    await until(() => !h.ari.channels.has(agent));
    await h.settle();
    expect(h.ctx.conversations.size).toBe(0);
  });

  it('consult call to an extension that forwards always: the extension itself rings', async () => {
    // Live 2026-11-15: 103 held a caller and called 111 (forward always to an outside number); the
    // consult went to that number and the transfer joined the caller with it, so 111 never rang.
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '103' });
    await a.extension({ number: '111', forwardAlways: { type: 'external', number: '+16315550132' } });
    const did = nextDid();
    await a.number(did, { type: 'extension', id: a.ext['103']!.id });
    h.ari.sip.set(a.ext['103']!.sip, { answerAfterMs: 5 });
    h.ari.sip.set(a.ext['111']!.sip, { answerAfterMs: 5 });
    h.ari.external.set('+16315550132', { answerAfterMs: 5 });
    const caller = h.ari.carrierCall(did, '+16315550120');
    const agent = await until(() => h.ari.peerOf(caller), 3000, 'connected');
    h.ari.hold(agent);
    await until(() => h.ari.channels.get(caller)!.moh);
    const consult = h.ari.deviceCall(a.ext['103']!.sip, '111');
    const target = await until(() => h.ari.peerOf(consult), 2000, 'consult connected');
    expect(h.ari.legsTo(a.ext['111']!.sip).map((l) => l.id)).toContain(target);
    expect(h.ari.legsTo('+16315550132')).toHaveLength(0);
    h.ari.referAttended(agent, consult);
    await until(() => h.ari.peerOf(caller) === target, 2000, 'caller joined with 111');
    h.ari.remoteHangup(caller);
    await h.settle();
  });

  it('an ordinary call between extensions (nothing on hold) still follows forward always', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '103' });
    await a.extension({ number: '111', forwardAlways: { type: 'external', number: '+16315550132' } });
    await a.number(nextDid(), null);
    h.ari.external.set('+16315550132', { answerAfterMs: 5 });
    const ph = h.ari.deviceCall(a.ext['103']!.sip, '111');
    await until(() => h.ari.legsTo('+16315550132')[0], 2000, 'forwarded to the outside number');
    expect(h.ari.legsTo(a.ext['111']!.sip)).toHaveLength(0);
    h.ari.remoteHangup(ph);
    await h.settle();
  });

  it("another account's 103 holding a call does not make this account's 103 -> 111 a consult call", async () => {
    // Live 2026-11-25 (Pereira Deli, pbx-5): 102 called 105 (forward always to an outside number)
    // with nothing on hold, but some other account's 102 held a call on the same node: "consult
    // call", forward always skipped, 105 rang. Extension numbers are only unique per account.
    const h = makeHarness(db.sql);
    const other = await new Account(db.sql).create();
    await other.extension({ number: '103' });
    const otherDid = nextDid();
    await other.number(otherDid, { type: 'extension', id: other.ext['103']!.id });
    h.ari.sip.set(other.ext['103']!.sip, { answerAfterMs: 5 });
    const otherCaller = h.ari.carrierCall(otherDid, '+16315550120');
    const otherAgent = await until(() => h.ari.peerOf(otherCaller), 3000, 'other account connected');
    h.ari.hold(otherAgent);
    await until(() => h.ari.channels.get(otherCaller)!.moh, 2000, 'other account on hold');

    const a = await new Account(db.sql).create();
    await a.extension({ number: '103' });
    await a.extension({ number: '111', forwardAlways: { type: 'external', number: '+16315550132' } });
    await a.number(nextDid(), null);
    h.ari.sip.set(a.ext['111']!.sip, { answerAfterMs: 5 });
    h.ari.external.set('+16315550132', { answerAfterMs: 5 });
    const ph = h.ari.deviceCall(a.ext['103']!.sip, '111');
    await until(() => h.ari.legsTo('+16315550132')[0], 2000, 'forwarded to the outside number');
    expect(h.ari.legsTo(a.ext['111']!.sip)).toHaveLength(0);
    h.ari.remoteHangup(ph);
    h.ari.remoteHangup(otherCaller);
    await h.settle();
  });

  // Found on the deployed system (2026-11-12, softphone): the phone answers call 1, answers call 2
  // (call waiting, which holds call 1) and transfers call 1 to call 2. Both of the phone's legs are
  // channels WE originated, and each conversation's session routes the CALLER (B / C), so the
  // consult conversation's released party is its session's primary. It used to be hung up by that
  // call flow's cleanup, which ended the joined call too.
  it('call waiting: two inbound calls answered on one phone, transfer one to the other -> callers bridged', async () => {
    const { h, a, did, caller: b, agent: a1 } = await connectedCall();
    const c = h.ari.carrierCall(did, '+16315551111');
    const a2 = await until(() => h.ari.peerOf(c), 3000, 'call 2 connected');
    expect(a2).not.toBe(a1);
    h.ari.hold(a1); // answering call 2 holds call 1
    await until(() => h.ari.channels.get(b)!.moh);
    h.ari.referAttended(a1, a2);
    await until(() => h.ari.peerOf(b) === c, 2000, 'B joined with C');
    expect(h.ari.channels.get(b)!.moh).toBe(false);
    await until(() => !h.ari.channels.has(a1) && !h.ari.channels.has(a2), 2000, 'phone legs dropped');
    expect(h.ari.transferProgressLog).toContainEqual({ channelId: a1, state: 'channel_answered' });
    // Stays up: nobody hangs up B or C on their own.
    await new Promise((r) => setTimeout(r, 50));
    expect(h.ari.channels.has(b) && h.ari.channels.has(c)).toBe(true);
    expect(h.ari.peerOf(b)).toBe(c);
    // C hangs up -> B is hung up, everything ends.
    h.ari.remoteHangup(c);
    await until(() => !h.ari.channels.has(b));
    await h.settle();
    const rows = (await a.cdrs()).filter((r) => r.direction === 'incoming');
    expect(rows).toHaveLength(2);
    const call1 = rows.find((r) => r.fromNumber === '+16315550000')!;
    const call2 = rows.find((r) => r.fromNumber === '+16315551111')!;
    expect(call1).toMatchObject({ outcome: 'answered', toExtension: '101' });
    expect(call2).toMatchObject({ outcome: 'answered', toExtension: '101' });
    // Call 2's leg lasts until C really hung up, not until the transfer.
    expect(call2.endedAt.getTime()).toBeGreaterThanOrEqual(call2.answeredAt!.getTime() + 45);
    expect(h.ctx.conversations.size).toBe(0);
    expect(h.ctx.bus.size).toBe(0);
  });

  it('call waiting, other direction: transfer call 2 to call 1 -> callers bridged', async () => {
    const { h, did, caller: b, agent: a1 } = await connectedCall();
    h.ari.hold(a1);
    const c = h.ari.carrierCall(did, '+16315551111');
    const a2 = await until(() => h.ari.peerOf(c), 3000, 'call 2 connected');
    h.ari.referAttended(a2, a1);
    await until(() => h.ari.peerOf(c) === b, 2000, 'C joined with B');
    expect(h.ari.channels.get(b)!.moh).toBe(false);
    await until(() => !h.ari.channels.has(a1) && !h.ari.channels.has(a2), 2000, 'phone legs dropped');
    await new Promise((r) => setTimeout(r, 50));
    expect(h.ari.peerOf(c)).toBe(b);
    h.ari.remoteHangup(b);
    await until(() => !h.ari.channels.has(c));
    await h.settle();
    expect(h.ctx.conversations.size).toBe(0);
    expect(h.ctx.bus.size).toBe(0);
  });

  it('phone with an outgoing call to 102 takes an inbound call and transfers 102 to the caller', async () => {
    // Call 1: B -> 101 (session primary B). Call 2: 101 dials 102 (session primary = 101's own leg).
    // REFER on call 2 with Replaces = call 1: B (call 1's primary) moves into call 2's bridge.
    const { h, a, caller: b } = await connectedCall();
    const out = h.ari.deviceCall(a.ext['101']!.sip, '102');
    const leg102 = await until(() => h.ari.peerOf(out), 2000, '102 connected');
    const a1 = await until(() => h.ari.peerOf(b));
    h.ari.referAttended(out, a1); // REFER on the outgoing call, Replaces = the inbound call's leg
    await until(() => h.ari.peerOf(leg102) === b, 2000, '102 joined with B');
    await until(() => !h.ari.channels.has(a1) && !h.ari.channels.has(out), 2000, 'phone legs dropped');
    await new Promise((r) => setTimeout(r, 50));
    expect(h.ari.peerOf(b)).toBe(leg102);
    h.ari.remoteHangup(leg102);
    await until(() => !h.ari.channels.has(b));
    await h.settle();
    expect(h.ctx.conversations.size).toBe(0);
    expect(h.ctx.bus.size).toBe(0);
  });

  it('attended transfer to an external number: the consult leg is still billed until it really ends', async () => {
    const { h, a, caller, agent } = await connectedCall();
    await a.number(nextDid(), null);
    h.ctx.cache.invalidateTenant(a.id);
    h.ari.external.set('+12015552222', { answerAfterMs: 5 });
    h.ari.hold(agent);
    const consult = h.ari.deviceCall(a.ext['101']!.sip, '2015552222');
    const target = await until(() => h.ari.peerOf(consult));
    h.ari.referAttended(agent, consult);
    await until(() => h.ari.peerOf(caller) === target);
    await new Promise((r) => setTimeout(r, 30));
    h.ari.remoteHangup(caller);
    await h.settle();
    const out = (await a.cdrs()).find((r) => r.direction === 'outgoing')!;
    expect(out).toMatchObject({ toNumber: '+12015552222', outcome: 'answered' });
    expect(out.endedAt.getTime()).toBeGreaterThanOrEqual(out.answeredAt!.getTime() + 25);
  });
});

// Spec §5: "CDRs per leg (direction, numbers, DID/extensions, start/answer/end, billable duration,
// outcome ...)". Live 2026-11-15 (course grader tickets, call_records): a transfer overwrote the
// main row's to_extension, so the extension that answered first was missing from call history
// ("no record of the internal call ... involving 108", "the incoming call's record lacks
// extension 102"). Now the main row keeps the first answerer and spans the whole call (billing
// unchanged); each transfer to an extension adds a free internal row (parent = main row).
describe('§5 CDRs of transferred calls', () => {
  /** The API's extension filter (services/api/src/routes/calls.ts, GET /calls?extension=). */
  async function searchExtension(a: Account, ext: string) {
    return db.sql<{ id: string; callId: string }[]>`
      select id, call_id from cdrs
       where tenant_id = ${a.id} and (from_extension = ${ext} or to_extension = ${ext})`;
  }

  it('blind transfer of an incoming call: main row = first answerer, child row = target', async () => {
    const { h, a, did, caller, agent } = await connectedCall();
    await new Promise((r) => setTimeout(r, 20));
    h.ari.referBlind(agent, '102');
    const leg102 = await until(() => h.ari.legsTo(a.ext['102']!.sip)[0], 2000, 'rings 102');
    await until(() => h.ari.peerOf(caller) === leg102.id, 2000, 'caller bridged to 102');
    await new Promise((r) => setTimeout(r, 20));
    h.ari.remoteHangup(caller);
    await h.settle();
    const rows = await a.cdrs();
    expect(rows).toHaveLength(2);
    const [main, child] = rows as [CdrRow, CdrRow];
    expect(main).toMatchObject({ parentId: null, direction: 'incoming', fromNumber: '+16315550000', toNumber: did, did, toExtension: '101', outcome: 'answered' });
    expect(child).toMatchObject({
      parentId: main.id,
      callId: main.callId,
      direction: 'internal',
      fromNumber: '+16315550000',
      fromExtension: null,
      toNumber: '102',
      toExtension: '102',
      did,
      outcome: 'answered',
      voicemail: false,
      charge: '0.000000',
      cost: '0.000000',
    });
    // The child starts at the transfer and ends with the call; the main row spans the whole call.
    expect(child.startedAt.getTime()).toBeGreaterThanOrEqual(main.answeredAt!.getTime() + 15);
    expect(child.answeredAt!.getTime()).toBeGreaterThanOrEqual(child.startedAt.getTime());
    expect(child.endedAt.getTime()).toBe(main.endedAt.getTime());
    // History search finds the call for either extension.
    expect((await searchExtension(a, '101')).map((r) => r.id)).toEqual([main.id]);
    expect((await searchExtension(a, '102')).map((r) => r.id)).toEqual([child.id]);
  });

  it('IVR -> 102 answers -> blind transfer to 108 (Zhang Animal Hospital ticket)', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '102' });
    await a.extension({ number: '108' });
    const menu = await a.ivr({ options: { '2': { type: 'extension', id: a.ext['102']!.id } } });
    const did = nextDid();
    await a.number(did, { type: 'ivr_menu', id: menu });
    h.ari.sip.set(a.ext['102']!.sip, { answerAfterMs: 5 });
    h.ari.sip.set(a.ext['108']!.sip, { answerAfterMs: 5 });
    const caller = h.ari.carrierCall(did, '+16315550144');
    await until(() => h.ari.channels.get(caller)?.answered, 2000, 'IVR answered');
    h.ari.dtmf(caller, '2');
    const agent = await until(() => h.ari.peerOf(caller), 3000, '102 connected');
    h.ari.referBlind(agent, '108');
    const leg108 = await until(() => h.ari.legsTo(a.ext['108']!.sip)[0], 2000, 'rings 108');
    await until(() => h.ari.peerOf(caller) === leg108.id);
    h.ari.remoteHangup(leg108.id);
    await h.settle();
    const rows = await a.cdrs();
    expect(rows.map((r) => [r.parentId === null, r.toExtension, r.outcome])).toEqual([
      [true, '102', 'answered'],
      [false, '108', 'answered'],
    ]);
    expect(new Set(rows.map((r) => r.callId)).size).toBe(1);
    expect(await searchExtension(a, '102')).toHaveLength(1);
    expect(await searchExtension(a, '108')).toHaveLength(1);
  });

  it("internal call 105 -> 108, 108 transfers the caller back to 105's own extension (Pioneer ticket)", async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '105' });
    await a.extension({ number: '108' });
    h.ari.sip.set(a.ext['105']!.sip, { answerAfterMs: 5 });
    h.ari.sip.set(a.ext['108']!.sip, { answerAfterMs: 5 });
    const ph105 = h.ari.deviceCall(a.ext['105']!.sip, '108');
    const leg108 = await until(() => h.ari.peerOf(ph105), 2000, '108 answered');
    h.ari.referBlind(leg108, '105');
    const leg105 = await until(() => h.ari.legsTo(a.ext['105']!.sip)[0], 2000, 'rings 105');
    await until(() => h.ari.peerOf(ph105) === leg105.id);
    h.ari.remoteHangup(ph105);
    await h.settle();
    const rows = await a.cdrs();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ parentId: null, direction: 'internal', fromExtension: '105', toNumber: '108', toExtension: '108', outcome: 'answered' });
    expect(rows[1]).toMatchObject({ parentId: rows[0]!.id, direction: 'internal', fromExtension: '105', toExtension: '105', outcome: 'answered' });
    // GET /calls?extension=108 finds the call (it didn't before the fix).
    expect((await searchExtension(a, '108')).map((r) => r.id)).toEqual([rows[0]!.id]);
  });

  it('internal call 105 -> 108, 108 transfers the caller to 109: the record has 108 and 109 (from PR #81)', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    for (const n of ['105', '108', '109']) await a.extension({ number: n });
    for (const n of ['108', '109']) h.ari.sip.set(a.ext[n]!.sip, { answerAfterMs: 5 });
    const ph105 = h.ari.deviceCall(a.ext['105']!.sip, '108');
    const leg108 = await until(() => h.ari.peerOf(ph105), 3000, '108 answered');
    h.ari.referBlind(leg108, '109');
    const leg109 = await until(() => h.ari.legsTo(a.ext['109']!.sip)[0], 2000, 'rings 109');
    await until(() => h.ari.peerOf(ph105) === leg109.id, 2000, '105 bridged to 109');
    h.ari.remoteHangup(ph105);
    await h.settle();
    const [main, leg] = await a.cdrs();
    expect(main).toMatchObject({ direction: 'internal', fromExtension: '105', toExtension: '108', outcome: 'answered', parentId: null });
    // The child row is between the parties left talking: 105 (still on the call) and 109.
    expect(leg).toMatchObject({ direction: 'internal', fromExtension: '105', toExtension: '109', outcome: 'answered', parentId: main!.id, charge: '0.000000' });
    expect((await searchExtension(a, '109')).map((r) => r.id)).toEqual([leg!.id]);
  });

  it('the caller transfers: the child row is from the party left on the call (108) to the target', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    for (const n of ['105', '108', '110']) {
      await a.extension({ number: n });
      h.ari.sip.set(a.ext[n]!.sip, { answerAfterMs: 5 });
    }
    const ph105 = h.ari.deviceCall(a.ext['105']!.sip, '108');
    const leg108 = await until(() => h.ari.peerOf(ph105), 2000, '108 answered');
    h.ari.referBlind(ph105, '110');
    const leg110 = await until(() => h.ari.legsTo(a.ext['110']!.sip)[0], 2000, 'rings 110');
    await until(() => h.ari.peerOf(leg108) === leg110.id);
    h.ari.remoteHangup(leg110.id);
    await h.settle();
    const rows = await a.cdrs();
    expect(rows[0]).toMatchObject({ fromExtension: '105', toExtension: '108' });
    expect(rows[1]).toMatchObject({ fromExtension: '108', fromNumber: '108', toExtension: '110', outcome: 'answered' });
  });

  it('transferred twice: one child row per target, the first ends at the second transfer', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    for (const n of ['101', '102', '103']) {
      await a.extension({ number: n });
      h.ari.sip.set(a.ext[n]!.sip, { answerAfterMs: 5 });
    }
    const did = nextDid();
    await a.number(did, { type: 'extension', id: a.ext['101']!.id });
    const caller = h.ari.carrierCall(did, '+16315550000');
    const agent = await until(() => h.ari.peerOf(caller), 3000, 'connected');
    h.ari.referBlind(agent, '102');
    const leg102 = await until(() => h.ari.legsTo(a.ext['102']!.sip)[0]);
    await until(() => h.ari.peerOf(caller) === leg102.id);
    await new Promise((r) => setTimeout(r, 20));
    h.ari.referBlind(leg102.id, '103');
    const leg103 = await until(() => h.ari.legsTo(a.ext['103']!.sip)[0]);
    await until(() => h.ari.peerOf(caller) === leg103.id);
    await new Promise((r) => setTimeout(r, 20));
    h.ari.remoteHangup(caller);
    await h.settle();
    const rows = await a.cdrs();
    expect(rows.map((r) => r.toExtension)).toEqual(['101', '102', '103']);
    const [main, to102, to103] = rows as [CdrRow, CdrRow, CdrRow];
    expect(to102.parentId).toBe(main.id);
    expect(to103.parentId).toBe(main.id);
    expect(to102.endedAt.getTime()).toBeLessThanOrEqual(to103.startedAt.getTime());
    expect(to103.endedAt.getTime()).toBe(main.endedAt.getTime());
  });

  it('target does not answer -> its row is no_answer + voicemail; the main row stays answered', async () => {
    const { h, a, caller, agent } = await connectedCall();
    h.ari.sip.set(a.ext['102']!.sip, { failCause: 20 });
    h.ari.referBlind(agent, '102');
    await until(() => h.uploads.begun.find((u) => u.mailboxId === a.ext['102']!.mailboxId));
    h.ari.remoteHangup(caller);
    await h.settle();
    const rows = await a.cdrs();
    expect(rows[0]).toMatchObject({ toExtension: '101', outcome: 'answered' });
    expect(rows[1]).toMatchObject({ toExtension: '102', outcome: 'no_answer', voicemail: true, answeredAt: null, billableSec: 0 });
  });

  it('attended transfer: the incoming call gets a child row for the target; the consult call keeps its own', async () => {
    const { h, a, caller, agent } = await connectedCall();
    h.ari.hold(agent);
    await until(() => h.ari.channels.get(caller)!.moh);
    const consult = h.ari.deviceCall(a.ext['101']!.sip, '102');
    const target = await until(() => h.ari.peerOf(consult), 2000, 'consult connected');
    h.ari.referAttended(agent, consult);
    await until(() => h.ari.peerOf(caller) === target);
    await new Promise((r) => setTimeout(r, 20));
    h.ari.remoteHangup(caller);
    await h.settle();
    const rows = await a.cdrs();
    const main = rows.find((r) => r.direction === 'incoming')!;
    const child = rows.find((r) => r.parentId === main.id)!;
    const consultRow = rows.find((r) => r.callId !== main.callId)!;
    expect(rows).toHaveLength(3);
    expect(main).toMatchObject({ toExtension: '101', outcome: 'answered' });
    expect(child).toMatchObject({ direction: 'internal', fromNumber: '+16315550000', toExtension: '102', outcome: 'answered', charge: '0.000000' });
    expect(child.answeredAt!.getTime()).toBe(child.startedAt.getTime()); // 102 was already on the line
    expect(child.endedAt.getTime()).toBe(main.endedAt.getTime());
    expect(consultRow).toMatchObject({ direction: 'internal', fromExtension: '101', toExtension: '102', outcome: 'answered' });
    // The consult call ends at the transfer (plus the 1 s grace before we hang the phone's consult
    // leg up = 10 ms here; a real phone hangs it up itself right after the NOTIFY), the joined call later.
    expect(consultRow.endedAt.getTime()).toBeLessThanOrEqual(child.startedAt.getTime() + 10 + 15);
    expect(consultRow.endedAt.getTime()).toBeLessThan(main.endedAt.getTime());
  });

  it('call waiting attended transfer between two callers: no extension child row', async () => {
    const { h, a, did, caller: b, agent: a1 } = await connectedCall();
    const c = h.ari.carrierCall(did, '+16315551111');
    const a2 = await until(() => h.ari.peerOf(c), 3000, 'call 2 connected');
    h.ari.hold(a1);
    h.ari.referAttended(a1, a2);
    await until(() => h.ari.peerOf(b) === c);
    h.ari.remoteHangup(c);
    await h.settle();
    const rows = await a.cdrs();
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.parentId === null && r.toExtension === '101')).toBe(true);
  });

  it('toll-free incoming call transferred: charged once, on the main row, for the whole call', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '101' });
    await a.extension({ number: '102' });
    const did = nextDid();
    await a.number(did, { type: 'extension', id: a.ext['101']!.id }, 'toll_free', 0.025);
    h.ari.sip.set(a.ext['101']!.sip, { answerAfterMs: 5 });
    h.ari.sip.set(a.ext['102']!.sip, { answerAfterMs: 5 });
    const caller = h.ari.carrierCall(did, '+16315550000');
    const agent = await until(() => h.ari.peerOf(caller), 3000);
    h.ari.referBlind(agent, '102');
    const leg102 = await until(() => h.ari.legsTo(a.ext['102']!.sip)[0]);
    await until(() => h.ari.peerOf(caller) === leg102.id);
    h.ari.remoteHangup(caller);
    await h.settle();
    const [main, child] = (await a.cdrs()) as [CdrRow, CdrRow];
    expect(main).toMatchObject({ billableSec: 30, toExtension: '101' });
    const [p] = await db.sql<{ tollFreeInPerMin: string }[]>`select toll_free_in_per_min from call_pricing limit 1`;
    expect(Number(main.charge)).toBeCloseTo((30 * Number(p!.tollFreeInPerMin)) / 60, 6);
    expect(Number(main.cost)).toBeGreaterThan(0);
    expect(child).toMatchObject({ toExtension: '102', charge: '0.000000', cost: '0.000000', includedSec: 0 });
    const [sum] = await db.sql<{ charge: string }[]>`select sum(charge) as charge from cdrs where call_id = ${main.callId}`;
    expect(Number(sum!.charge)).toBeCloseTo(Number(main.charge), 6);
  });

  it('outgoing call the phone transfers to 102: vendor leg billed once, 102 on a free child row', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.number(nextDid(), null);
    await a.extension({ number: '101' });
    await a.extension({ number: '102' });
    h.ari.external.set('+12015550123', { answerAfterMs: 5 });
    h.ari.sip.set(a.ext['102']!.sip, { answerAfterMs: 5 });
    const ph = h.ari.deviceCall(a.ext['101']!.sip, '2015550123');
    const vendor = await until(() => h.ari.peerOf(ph));
    h.ari.referBlind(ph, '102');
    const leg = await until(() => h.ari.legsTo(a.ext['102']!.sip)[0]);
    await until(() => h.ari.peerOf(vendor) === leg.id);
    h.ari.remoteHangup(vendor);
    await h.settle();
    const [main, child] = (await a.cdrs()) as [CdrRow, CdrRow];
    expect(main).toMatchObject({ direction: 'outgoing', fromExtension: '101', toNumber: '+12015550123', toExtension: null, vendor: 'us' });
    expect(child).toMatchObject({ direction: 'internal', fromNumber: '+12015550123', fromExtension: null, toExtension: '102', vendor: null, charge: '0.000000', includedSec: 0 });
  });
});
