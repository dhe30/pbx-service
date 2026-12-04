import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Account, makeHarness, nextDid, sleep, startDb, until, type Db, type Harness } from '../harness/env.js';

// Course spec §3 "Voicemail": "Callers hear the greeting and leave a message. Play and delete
// messages on the web or by dialing *98, which uses Cisco Unity Connection's standard conversation:
// main menu 1 new messages, 3 1 saved messages; during playback 1 restart, 2 save, 3 delete,
// ## next (unchanged); after playback 1 replay, 2 save, 3 delete, # next (unchanged). Changes show
// in both places."
// §6: "serve voicemail and recordings as WAV (16-bit PCM mono, 8 kHz)".

let db: Db;
beforeAll(async () => {
  db = await startDb();
});
afterAll(async () => db?.close());

describe('§3 Voicemail: leaving a message', () => {
  it('plays the mailbox greeting (customer upload), then records with a beep; # ends it', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    const e = await a.extension({ number: '101' });
    const mb = a.ext['101']!.mailboxId!;
    const greeting = '11111111-1111-4111-8111-111111111111';
    await db.sql`insert into media (id, tenant_id, kind, object_key, format) values (${greeting}, ${a.id}, 'greeting', 'g', 'wav')`;
    await db.sql`update mailboxes set greeting_media_id = ${greeting} where id = ${mb}`;
    await db.sql`update extensions set ring_timeout_sec = 5 where id = ${e}`;
    const did = nextDid();
    await a.number(did, { type: 'extension', id: e });
    const caller = h.ari.carrierCall(did, '+16315550000');
    const up = await until(() => h.uploads.begun.find((u) => u.kind === 'voicemail'), 3000, 'recording');
    expect(h.ari.plays.filter((p) => p.channelId === caller).map((p) => p.media)).toContain(`sound:/cache/${greeting}`);
    expect(up).toMatchObject({ tenantId: a.id, mailboxId: mb, callerNumber: '+16315550000' });
    h.ari.remoteHangup(caller);
    await h.settle();
    expect(h.uploads.finished).toContain(up.name);
  });

  // Live 2026-11-15: course callers put the call on hold mid-message; Asterisk ends the recording
  // after 4 s without audio ("No audio available") and we used to say goodbye and hang up.
  async function voicemailCall(env: Record<string, string> = {}) {
    const h = makeHarness(db.sql, env);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '101' });
    const did = nextDid();
    await a.number(did, { type: 'voicemail', id: a.ext['101']!.mailboxId! });
    const caller = h.ari.carrierCall(did, '+16315550000');
    const up = await until(() => h.uploads.begun.find((u) => u.kind === 'voicemail'), 3000, 'recording');
    await until(() => h.ari.recordings.has(up.name), 2000, 'recording started');
    const goodbyes = () => h.ari.plays.filter((p) => p.channelId === caller && p.media === 'sound:vm-goodbye').length;
    return { h, caller, name: up.name, goodbyes };
  }

  // Live 2026-11-27: with a 5 s silence limit Asterisk stopped a quiet caller's message and trimmed
  // the silence, leaving an empty file the uploader dropped.
  it('silence never ends the message: it records until hangup, # or the maximum length', async () => {
    const { h, caller, name } = await voicemailCall();
    expect(h.ari.channelRecordStarts).toEqual([expect.objectContaining({ name, channelId: caller })]);
    expect(h.ari.recordSilenceLimits.get(name)).toBe(0);
    h.ari.remoteHangup(caller);
    await h.settle();
  });

  it('caller holds mid-message: the recording continues in the same file once they come back', async () => {
    const { h, caller, name, goodbyes } = await voicemailCall();
    h.ari.hold(caller);
    h.ari.finishRecording(name); // Asterisk: "No audio available" 4 s into the hold
    await sleep(100);
    expect(goodbyes()).toBe(0);
    expect(h.ari.channels.has(caller)).toBe(true); // not hung up on
    expect(h.uploads.finished).not.toContain(name);
    h.ari.unhold(caller);
    await until(() => h.ari.channelRecordStarts.length === 2, 2000, 'recording resumed');
    expect(h.ari.channelRecordStarts[1]).toMatchObject({ name, channelId: caller, ifExists: 'append', beep: false });
    expect(h.ari.channelRecordStarts[0]).toMatchObject({ beep: true });
    h.ari.remoteHangup(caller); // the caller ends the message
    await h.settle();
    expect(h.uploads.finished.filter((n) => n === name)).toHaveLength(1);
    expect(goodbyes()).toBe(0);
  });

  it('caller never comes back from hold: the message is saved and the call ends after the wait', async () => {
    const { h, caller, name, goodbyes } = await voicemailCall({ VOICEMAIL_HOLD_WAIT_SEC: '1' });
    h.ari.hold(caller);
    h.ari.finishRecording(name);
    await until(() => goodbyes() === 1, 3000, 'goodbye after the hold wait');
    expect(h.ari.channelRecordStarts).toHaveLength(1);
    await until(() => h.uploads.finished.includes(name), 2000, 'saved');
    h.ari.remoteHangup(caller);
    await h.settle();
  });

  it('caller hangs up while on hold: the message is saved, no goodbye', async () => {
    const { h, caller, name, goodbyes } = await voicemailCall();
    h.ari.hold(caller);
    h.ari.finishRecording(name);
    await sleep(50);
    h.ari.remoteHangup(caller);
    await h.settle();
    expect(h.uploads.finished).toContain(name);
    expect(h.ari.channelRecordStarts).toHaveLength(1);
    expect(goodbyes()).toBe(0);
  });

  it('a recording that ends without a hold (silence, #, max length) still ends the call as before', async () => {
    const { h, caller, name, goodbyes } = await voicemailCall();
    h.ari.finishRecording(name);
    await until(() => goodbyes() === 1, 2000, 'goodbye');
    expect(h.ari.channelRecordStarts).toHaveLength(1);
    expect(h.uploads.finished).toContain(name);
    h.ari.remoteHangup(caller);
    await h.settle();
  });

  it('a hold during the greeting is noticed too', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '101' });
    const did = nextDid();
    await a.number(did, { type: 'voicemail', id: a.ext['101']!.mailboxId! });
    const caller = h.ari.carrierCall(did, '+16315550000');
    await until(() => h.ari.plays.find((p) => p.channelId === caller), 2000, 'greeting');
    h.ari.hold(caller);
    const up = await until(() => h.uploads.begun.find((u) => u.kind === 'voicemail'), 3000, 'recording');
    await until(() => h.ari.recordings.has(up.name), 2000, 'recording started');
    h.ari.finishRecording(up.name);
    await sleep(100);
    expect(h.ari.plays.filter((p) => p.channelId === caller && p.media === 'sound:vm-goodbye')).toHaveLength(0);
    h.ari.unhold(caller);
    await until(() => h.ari.channelRecordStarts.length === 2, 2000, 'recording resumed');
    h.ari.remoteHangup(caller);
    await h.settle();
  });

  // Smithtown Home Health 2026-12-03 10:40 UTC ("no message for extension 102"): the caller held
  // while 102 rang and was still held when its voicemail started recording. The hold came before
  // voicemail subscribed, so the "No audio available" end looked normal: goodbye, hangup, empty file.
  it('caller already on hold when the ringing extension goes to voicemail: waits for them to come back', async () => {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    const e = await a.extension({ number: '102' });
    await db.sql`update extensions set ring_timeout_sec = 5 where id = ${e}`;
    const did = nextDid();
    await a.number(did, { type: 'extension', id: e });
    const caller = h.ari.carrierCall(did, '+16315551081');
    await until(() => h.ari.legsTo(a.ext['102']!.sip)[0], 2000, 'rings 102');
    h.ari.hold(caller);
    const up = await until(() => h.uploads.begun.find((u) => u.kind === 'voicemail'), 4000, 'recording');
    await until(() => h.ari.recordings.has(up.name), 2000, 'recording started');
    h.ari.finishRecording(up.name); // Asterisk: "No audio available" 4 s into the message
    await sleep(100);
    expect(h.ari.plays.filter((p) => p.channelId === caller && p.media === 'sound:vm-goodbye')).toHaveLength(0);
    expect(h.ari.channels.has(caller)).toBe(true);
    h.ari.unhold(caller);
    await until(() => h.ari.channelRecordStarts.length === 2, 2000, 'recording resumed');
    expect(h.ari.channelRecordStarts[1]).toMatchObject({ name: up.name, ifExists: 'append', beep: false });
    h.ari.remoteHangup(caller);
    await h.settle();
    expect(h.uploads.finished.filter((n) => n === up.name)).toHaveLength(1);
  });

  it('records as wav (Asterisk "wav" = 16-bit signed linear PCM, 8 kHz, mono)', async () => {
    const { AriClient } = await import('../../src/ari/client.js');
    const calls: { body?: string; url: string }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), body: init.body as string });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      const c = new AriClient({ url: 'http://127.0.0.1:8088', user: 'u', password: 'p', app: 'pbx-app' });
      await c.recordChannel('ch', { name: 'vm-x', maxDurationSeconds: 120, maxSilenceSeconds: 5, beep: true, terminateOn: '#' });
      await c.snoop('ch', 'sn-1');
      await c.recordChannel('sn-1', { name: 'rec-x', maxDurationSeconds: 0, maxSilenceSeconds: 0, beep: false, terminateOn: 'none' });
    } finally {
      globalThis.fetch = realFetch;
    }
    const records = calls.filter((c) => new URL(c.url).pathname.endsWith('/record'));
    expect(records).toHaveLength(2);
    for (const c of records) expect(new URL(c.url).searchParams.get('format')).toBe('wav');
    expect(new URL(calls[0]!.url).searchParams.get('terminateOn')).toBe('#');
    // Call recording: a snoop on each party (what it says) in our app, never a bridge recording.
    const snoop = new URL(calls[1]!.url);
    expect(snoop.pathname).toBe('/ari/channels/ch/snoop');
    expect(Object.fromEntries(snoop.searchParams)).toMatchObject({ spy: 'in', app: 'pbx-app', appArgs: 'snoop', snoopId: 'sn-1' });
    expect(calls.some((c) => c.url.includes('/bridges/'))).toBe(false);
  });
});

describe('§3 *98: Cisco Unity standard conversation', () => {
  async function mailbox() {
    const h = makeHarness(db.sql);
    const a = await new Account(db.sql).create();
    await a.extension({ number: '101' });
    const mb = a.ext['101']!.mailboxId!;
    const t0 = Date.now() - 60_000;
    // New messages play newest first: m1 (left last) is the first one played, then m2.
    const m2 = await a.voicemail(mb, false, new Date(t0));
    const m1 = await a.voicemail(mb, false, new Date(t0 + 1000));
    const s1 = await a.voicemail(mb, true, new Date(t0 + 2000));
    const call = () => h.ari.deviceCall(a.ext['101']!.sip, '*98');
    return { h, a, mb, m1, m2, s1, call };
  }
  const heard = async (id: string) => (await db.sql<{ heard: boolean }[]>`select heard from voicemails where id = ${id}`)[0]?.heard ?? 'deleted';
  /** Wait until the caller hears `media` for the `n`th time. */
  const heardPrompt = (h: Harness, ch: string, media: string, n = 1) =>
    until(() => h.ari.plays.filter((p) => p.channelId === ch && p.media === media).length >= n, 3000, `${media} x${n}`);
  const msgPlays = (h: Harness, ch: string) => h.ari.plays.filter((p) => p.channelId === ch && p.media.startsWith('sound:/cache/')).map((p) => p.media);

  it('main menu says how many new messages; 1 plays NEW messages newest first (the one just left)', async () => {
    const { h, m1, call } = await mailbox();
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    expect(h.ari.plays.filter((p) => p.channelId === ch).map((p) => p.media)).toContain('number:2');
    h.ari.dtmf(ch, '1');
    await until(() => msgPlays(h, ch).length === 1);
    const [newest] = await db.sql<{ mediaId: string }[]>`select media_id from voicemails where id = ${m1}`;
    expect(msgPlays(h, ch)[0]).toBe(`sound:/cache/${newest!.mediaId}`);
    h.ari.remoteHangup(ch);
    await h.settle();
    expect(h.ari.channels.has(ch)).toBe(false);
  });

  // 2026-11-24 tickets: a busy mailbox got a new message while the caller was in the *98 menu;
  // newest-first played and deleted THAT one, and "all new messages from before the call" stayed.
  it('a message left DURING the *98 call is not played (or deleted): 3 removes one from before the call', async () => {
    const { h, a, mb, m1, call } = await mailbox();
    h.ari.playMs = 40;
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    const late = await a.voicemail(mb, false, new Date(Date.now() + 1000)); // arrives mid-call
    h.ari.dtmf(ch, '1');
    await until(() => msgPlays(h, ch).length === 1);
    const [first] = await db.sql<{ mediaId: string }[]>`select media_id from voicemails where id = ${m1}`;
    expect(msgPlays(h, ch)[0]).toBe(`sound:/cache/${first!.mediaId}`);
    h.ari.dtmf(ch, '3');
    await until(async () => (await heard(m1)) === 'deleted', 2000, 'm1 deleted');
    expect(await heard(late)).toBe(false); // untouched, still new
    h.ari.remoteHangup(ch);
    await h.settle();
  });

  // 2026-12-03 Oakwood ext 101: with slow storage a message was saved in the DB minutes after it was
  // left. Its created_at was the save time, so a *98 call started in between did not offer it.
  it('a message left BEFORE the *98 call but saved during it (slow storage) is offered: 3 deletes it', async () => {
    const { h, a, mb, call } = await mailbox();
    h.ari.playMs = 40;
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    const mediaId = randomUUID();
    await h.ctx.repo.saveUploadedRecording({
      mediaId, tenantId: a.id, kind: 'voicemail', objectKey: `vm/${mediaId}.wav`, durationMs: 3000,
      callId: null, mailboxId: mb, callerNumber: '+16315550100',
      createdAt: new Date(Date.now() - 20_000).toISOString(), // recorded 20 s ago: newest of the mailbox
    });
    h.ari.dtmf(ch, '1');
    await until(() => msgPlays(h, ch).length === 1);
    expect(msgPlays(h, ch)[0]).toBe(`sound:/cache/${mediaId}`);
    h.ari.dtmf(ch, '3');
    await until(async () => (await db.sql`select 1 from voicemails where media_id = ${mediaId}`).length === 0, 2000, 'late-saved message deleted');
    h.ari.remoteHangup(ch);
    await h.settle();
  });

  it('during playback: 2 saves (new -> saved) and moves to the next message', async () => {
    const { h, m1, m2, call } = await mailbox();
    h.ari.playMs = 40; // messages take a while to play, so keys arrive DURING playback
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    h.ari.dtmf(ch, '1');
    await until(() => msgPlays(h, ch).length === 1);
    h.ari.dtmf(ch, '2');
    await until(async () => (await heard(m1)) === true, 2000, 'm1 saved');
    await heardPrompt(h, ch, 'sound:vm-msgsaved');
    await until(() => msgPlays(h, ch).length === 2, 2000, 'next message');
    expect(await heard(m2)).toBe(false);
    h.ari.remoteHangup(ch);
    await h.settle();
  });

  it('during playback: 3 deletes (gone from the web inbox too)', async () => {
    const { h, m1, call } = await mailbox();
    h.ari.playMs = 40;
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    h.ari.dtmf(ch, '1');
    await until(() => msgPlays(h, ch).length === 1);
    h.ari.dtmf(ch, '3');
    await until(async () => (await heard(m1)) === 'deleted', 2000, 'deleted');
    await heardPrompt(h, ch, 'sound:vm-deleted');
    h.ari.remoteHangup(ch);
    await h.settle();
  });

  it('the call trace records each key, each message played and each save/delete (2026-11-18 ticket)', async () => {
    const { h, m1, m2, call } = await mailbox();
    h.ari.playMs = 40;
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    h.ari.dtmf(ch, '1');
    await until(() => msgPlays(h, ch).length === 1);
    h.ari.dtmf(ch, '3'); // delete m1
    await until(async () => (await heard(m1)) === 'deleted', 2000, 'deleted');
    await until(() => msgPlays(h, ch).length === 2, 2000, 'next message');
    h.ari.dtmf(ch, '2'); // save m2
    await until(async () => (await heard(m2)) === true, 2000, 'm2 saved');
    h.ari.remoteHangup(ch);
    await h.settle();

    type Step = { msg: string; [k: string]: unknown };
    const end = h.logs.find((l) => l.msg === 'call ended' && l.ch === ch) as { trace?: { steps: Step[] } } | undefined;
    const steps = end!.trace!.steps;
    const keys = steps.filter((st) => st.msg === 'vm: key').map((st) => `${st.menu}:${st.digit}`);
    expect(keys).toEqual(['main:1', 'during:3', 'during:2']);
    expect(steps.find((st) => st.msg === 'vm: main menu')).toMatchObject({ new: 2 });
    expect(steps.find((st) => st.msg === 'vm: list')).toMatchObject({ list: 'new', count: 2 });
    expect(steps.filter((st) => st.msg === 'vm: playing').map((st) => st.voicemail)).toEqual([m1, m2]);
    // Deletes and saves change the mailbox: they get a log line of their own too.
    expect(h.logs.find((l) => l.msg === 'vm: message deleted' && l.ch === ch)).toMatchObject({ voicemail: m1 });
    expect(h.logs.find((l) => l.msg === 'vm: message saved' && l.ch === ch)).toMatchObject({ voicemail: m2 });
  });

  it('during playback: 1 restarts the message', async () => {
    const { h, call } = await mailbox();
    h.ari.playMs = 40;
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    h.ari.dtmf(ch, '1');
    await until(() => msgPlays(h, ch).length === 1);
    h.ari.dtmf(ch, '1');
    await until(() => msgPlays(h, ch).length === 2, 2000, 'restarted');
    expect(msgPlays(h, ch)[0]).toBe(msgPlays(h, ch)[1]);
    h.ari.remoteHangup(ch);
    await h.settle();
  });

  it('during playback: ## skips to the next message, leaving it NEW (unchanged)', async () => {
    const { h, m1, call } = await mailbox();
    h.ari.playMs = 40;
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    h.ari.dtmf(ch, '1');
    await until(() => msgPlays(h, ch).length === 1);
    h.ari.dtmf(ch, '##');
    await until(() => msgPlays(h, ch).length === 2, 2000, 'next message');
    expect(msgPlays(h, ch)[0]).not.toBe(msgPlays(h, ch)[1]);
    expect(await heard(m1)).toBe(false);
    h.ari.remoteHangup(ch);
    await h.settle();
  });

  it('after playback: 1 replay, 2 save, 3 delete, # next unchanged', async () => {
    const { h, m1, m2, call } = await mailbox();
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    h.ari.dtmf(ch, '1');
    // m1 plays to the end -> after-playback menu
    await heardPrompt(h, ch, 'sound:beep');
    h.ari.dtmf(ch, '1'); // replay
    await until(() => msgPlays(h, ch).length === 2);
    await heardPrompt(h, ch, 'sound:beep', 2);
    h.ari.dtmf(ch, '#'); // next, m1 unchanged
    await until(() => msgPlays(h, ch).length === 3);
    expect(await heard(m1)).toBe(false);
    await heardPrompt(h, ch, 'sound:beep', 3);
    h.ari.dtmf(ch, '2'); // save m2
    await until(async () => (await heard(m2)) === true);
    // End of the list -> "no more messages", back at the main menu.
    await heardPrompt(h, ch, 'sound:vm-nomore');
    await heardPrompt(h, ch, 'sound:vm-onefor', 2);
    h.ari.remoteHangup(ch);
    await h.settle();
  });

  it('after playback: 3 deletes', async () => {
    const { h, m1, call } = await mailbox();
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    h.ari.dtmf(ch, '1');
    await heardPrompt(h, ch, 'sound:beep');
    h.ari.dtmf(ch, '3');
    await until(async () => (await heard(m1)) === 'deleted');
    h.ari.remoteHangup(ch);
    await h.settle();
  });

  it('main menu 3 then 1 plays SAVED messages', async () => {
    const { h, s1, call } = await mailbox();
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    h.ari.dtmf(ch, '31');
    const media = await until(() => msgPlays(h, ch)[0]);
    const [row] = await db.sql<{ mediaId: string }[]>`select media_id from voicemails where id = ${s1}`;
    expect(media).toBe(`sound:/cache/${row!.mediaId}`);
    h.ari.remoteHangup(ch);
    await h.settle();
  });

  it('a change on the web (row deleted / marked heard) shows up on the next *98 call', async () => {
    const { h, a, mb, m1, call } = await mailbox();
    await db.sql`delete from voicemails where id = ${m1}`; // DELETE /voicemails/:id on the web
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    expect(h.ari.plays.filter((p) => p.channelId === ch).map((p) => p.media)).toContain('number:1');
    h.ari.remoteHangup(ch);
    await h.settle();
    const c = await h.ctx.repo.countVoicemails(a.id, mb);
    expect(c).toEqual({ new: 1, saved: 1 });
  });

  it('*98 itself is an internal CDR (free)', async () => {
    const { h, a, call } = await mailbox();
    const ch = call();
    await heardPrompt(h, ch, 'sound:vm-onefor');
    await sleep(5);
    h.ari.remoteHangup(ch);
    await h.settle();
    const [row] = await a.cdrs();
    expect(row).toMatchObject({ direction: 'internal', toNumber: '*98', outcome: 'answered', charge: '0.000000', fromExtension: '101' });
    // Answered by the PBX itself: the answer time is set like any answered call's.
    expect(row!.answeredAt).not.toBeNull();
    expect(row!.endedAt.getTime()).toBeGreaterThanOrEqual(row!.answeredAt!.getTime());
  });
});
