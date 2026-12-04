import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { metrics } from '../src/metrics.js';
import { MAX_UPLOADS, SWEEP_UPLOADS, Uploader, type SpoolMeta } from '../src/uploader.js';
import { MIX_SLICE_SAMPLES, mixWavs, mixWavsAsync, wavData, wavHeader } from '../src/wav.js';
import { readFile } from 'node:fs/promises';

// pbx_upload_backlog counts finished recordings waiting for upload, not recordings of calls in
// progress (2026-11-26: pbx-7 had 131 sidecars, 0 finished, 0 failed uploads, and the alert fired).

const gauge = async (g: { get(): Promise<{ values: { value: number }[] }> }) => (await g.get()).values[0]?.value;

describe('Uploader spool gauges', () => {
  let dir: string;
  let uploaded: string[];
  let storeFails: boolean;
  let up: Uploader;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'spool-'));
    uploaded = [];
    storeFails = false;
    up = new Uploader(
      dir,
      { saveUploadedRecording: async () => {} },
      {
        putFile: async (key: string) => {
          if (storeFails) throw new Error('object store down');
          uploaded.push(key);
        },
      },
      pino({ level: 'silent' }),
    );
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A spooled recording whose wav was last written `wavAgeSec` ago. */
  async function spool(name: string, ready: boolean, wavAgeSec: number): Promise<void> {
    const meta: SpoolMeta = {
      kind: 'recording',
      mediaId: `00000000-0000-4000-8000-00000000000${name.length % 10}`,
      tenantId: '00000000-0000-4000-8000-000000000001',
      callId: null,
      mailboxId: null,
      createdAt: new Date(Date.now() - (wavAgeSec + 60) * 1000).toISOString(),
      ready,
    };
    await writeFile(join(dir, `${name}.meta.json`), JSON.stringify(meta));
    const wav = join(dir, `${name}.wav`);
    await writeFile(wav, Buffer.alloc(44 + 16000)); // 1 s of 8 kHz 16-bit audio
    const t = new Date(Date.now() - wavAgeSec * 1000);
    await utimes(wav, t, t);
  }

  // 2026-12-03: 1,690 voicemails waited up to 3 h behind call recordings swept in directory order.
  it('a sweep takes voicemails first, then the oldest recordings first', async () => {
    const at = async (name: string, kind: SpoolMeta['kind'], ageMin: number) => {
      await spool(name, true, 60);
      const meta = JSON.parse(await readFile(join(dir, `${name}.meta.json`), 'utf8')) as SpoolMeta;
      await writeFile(join(dir, `${name}.meta.json`), JSON.stringify({ ...meta, kind, createdAt: new Date(Date.now() - ageMin * 60_000).toISOString() }));
    };
    await at('rec-new', 'recording', 1);
    await at('vm-new', 'voicemail', 2);
    await at('rec-old', 'recording', 120);
    await at('vm-old', 'voicemail', 90);
    await at('rec-mid', 'recording', 30);
    const taken: string[] = [];
    const real = (up as unknown as { process(n: string): Promise<void> }).process.bind(up);
    (up as unknown as { process(n: string): Promise<void> }).process = (n: string) => {
      taken.push(n);
      return real(n);
    };
    await up.sweep();
    expect(taken).toEqual(['vm-old', 'vm-new', 'rec-old', 'rec-mid', 'rec-new']);
    expect(await readdir(dir)).toEqual([]);
  });

  it('counts recordings still being written as in progress, not as backlog, and leaves them', async () => {
    await spool('live-a', false, 5);
    await spool('live-b', false, 30);
    await up.sweep();
    expect(await gauge(metrics.uploadBacklog)).toBe(0);
    expect(await gauge(metrics.recordingsInProgress)).toBe(2);
    expect(await gauge(metrics.uploadOldestWaiting)).toBe(0);
    expect(uploaded).toEqual([]);
    expect((await readdir(dir)).length).toBe(4);
  });

  it('counts finished recordings the store refuses as backlog, with the oldest waiting time', async () => {
    storeFails = true;
    await spool('done-a', true, 900);
    await spool('done-b', true, 60);
    await spool('live', false, 5);
    await up.sweep();
    expect(await gauge(metrics.uploadBacklog)).toBe(2);
    expect(await gauge(metrics.recordingsInProgress)).toBe(1);
    expect(await gauge(metrics.uploadOldestWaiting)).toBeGreaterThanOrEqual(899);
    expect((await readdir(dir)).length).toBe(6); // nothing deleted while the upload fails
  });

  it('treats a recording whose wav stopped growing as finished (app died) and uploads it', async () => {
    await spool('orphaned', false, 300);
    await up.sweep();
    expect(await gauge(metrics.uploadBacklog)).toBe(1); // counted before this sweep's upload
    expect(uploaded).toHaveLength(1);
    expect(await readdir(dir)).toEqual([]);
    await up.sweep();
    expect(await gauge(metrics.uploadBacklog)).toBe(0);
    expect(await gauge(metrics.uploadOldestWaiting)).toBe(0);
  });
});

// 2026-12-03: a sweep started every minute beside the ones still running, so slow storage got one
// more simultaneous upload each minute; uploads of calls that just ended had no limit at all.
describe('Uploader limits how much it uploads at once', () => {
  let dir: string;
  let up: Uploader;
  let active: number;
  let max: number;
  let started: string[];
  let blocked: { ok: () => void; fail: () => void }[];
  let slow: boolean;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'spool-'));
    active = max = 0;
    started = [];
    blocked = [];
    slow = true;
    up = new Uploader(dir, { saveUploadedRecording: async () => {} }, {
      putFile: async (key: string) => {
        started.push(key);
        max = Math.max(max, ++active);
        try {
          if (slow) await new Promise<void>((ok, no) => blocked.push({ ok, fail: () => no(new Error('503')) }));
        } finally {
          active--;
        }
      },
    }, pino({ level: 'silent' }));
  });
  afterEach(async () => {
    release('ok');
    await rm(dir, { recursive: true, force: true });
  });

  function release(how: 'ok' | 'fail'): void {
    slow = false;
    for (const b of blocked.splice(0)) b[how]();
  }

  async function spool(name: string): Promise<void> {
    await up.begin(name, { kind: 'recording', mediaId: name, tenantId: 't', callId: null, mailboxId: null });
    await writeFile(join(dir, `${name}.wav`), Buffer.alloc(44 + 16000));
  }
  async function spoolReady(name: string): Promise<void> {
    await spool(name);
    const path = join(dir, `${name}.meta.json`);
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), ready: true }));
  }
  async function until(cond: () => boolean | Promise<boolean>): Promise<void> {
    for (let i = 0; i < 200 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 10));
    expect(await cond()).toBe(true);
  }
  const empty = async () => (await readdir(dir)).length === 0;

  it('a sweep that is still running is not joined by another, but the gauges stay fresh', async () => {
    for (let i = 0; i < 6; i++) await spoolReady(`r${i}`);
    const first = up.sweep();
    await until(() => active === SWEEP_UPLOADS);
    await spoolReady('later');
    for (let i = 0; i < 5; i++) await up.sweep(); // returns at once
    expect(max).toBe(SWEEP_UPLOADS);
    expect(await gauge(metrics.uploadBacklog)).toBe(7);
    release('ok');
    await first;
    await up.sweep(); // the next one picks up what came later
    expect(await empty()).toBe(true);
  });

  it('calls that end together share the limit with the sweep, and every file is uploaded once', async () => {
    for (let i = 0; i < 4; i++) await spoolReady(`old${i}`);
    const sweep = up.sweep();
    await until(() => active === SWEEP_UPLOADS);
    for (let i = 0; i < 10; i++) {
      await spool(`new${i}`);
      await up.finish(`new${i}`);
    }
    await until(() => active === MAX_UPLOADS);
    await new Promise((r) => setTimeout(r, 50));
    expect(max).toBe(MAX_UPLOADS);
    release('ok');
    await sweep;
    await until(empty);
    expect(max).toBeLessThanOrEqual(MAX_UPLOADS);
    expect(started).toHaveLength(14);
    expect(new Set(started).size).toBe(14);
  });

  it('frozen DB saves free their slots; each file is retried only after its save ended', async () => {
    slow = false;
    let frozen = true;
    const saves: string[] = [];
    const stuck: ((err: Error) => void)[] = [];
    up = new Uploader(dir, {
      saveUploadedRecording: async (r) => {
        saves.push(r.mediaId);
        if (frozen) await new Promise<void>((_, reject) => stuck.push(reject));
      },
    }, { putFile: async () => {} }, pino({ level: 'silent' }), 30);

    for (let i = 0; i < MAX_UPLOADS + 2; i++) await spoolReady(`r${i}`);
    await up.sweep(); // ends although no save ever answered
    expect(saves).toHaveLength(MAX_UPLOADS + 2);
    await up.sweep(); // no second save while the first one is pending
    expect(saves).toHaveLength(MAX_UPLOADS + 2);
    expect(await readdir(dir)).toHaveLength(2 * (MAX_UPLOADS + 2)); // nothing deleted

    frozen = false;
    await spool('new'); // other recordings still get through
    await up.finish('new');
    await until(async () => !(await readdir(dir)).some((f) => f.startsWith('new')));

    for (const reject of stuck.splice(0)) reject(new Error('connection closed'));
    await new Promise((r) => setTimeout(r, 0));
    await up.sweep();
    expect(await empty()).toBe(true);
  });

  it('failed uploads free their slots: the files stay and the next sweep uploads them', async () => {
    for (let i = 0; i < 2; i++) await spoolReady(`r${i}`);
    const sweep = up.sweep();
    await until(() => active === 2);
    release('fail');
    await sweep;
    expect(await readdir(dir)).toHaveLength(4);
    await up.sweep();
    expect(await empty()).toBe(true);
  });
});

describe('Call recording parts (one file per party)', () => {
  const tone = (v: number, n: number) => {
    const d = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) d.writeInt16LE(v, i * 2);
    return Buffer.concat([wavHeader(d.length), d]);
  };

  it('mixWavs adds the samples, clips, and lasts as long as the longest part', () => {
    const out = mixWavs([tone(1000, 8000), tone(-300, 4000)]);
    const d = wavData(out);
    expect(d.length).toBe(16000);
    expect(d.readInt16LE(0)).toBe(700);
    expect(d.readInt16LE(2 * 7999)).toBe(1000);
    expect(wavData(mixWavs([tone(30000, 10), tone(30000, 10)])).readInt16LE(0)).toBe(32767);
    expect(out.readUInt32LE(24)).toBe(8000);
  });

  // Live 2026-11-27: mixing a long recording in one go stalled the ARI app's event loop for ~1 s.
  it('mixWavsAsync gives the same file as mixWavs and yields to the event loop between slices', async () => {
    const n = MIX_SLICE_SAMPLES * 3 + 123; // a bit over 3 slices
    const ramp = (k: number) => {
      const d = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) d.writeInt16LE(((i * k) % 60000) - 30000, i * 2);
      return Buffer.concat([wavHeader(d.length), d]);
    };
    const a = ramp(7), b = tone(-1234, n - 5000);
    let yields = 0;
    const out = await mixWavsAsync([a, b], async () => { yields++; });
    expect(yields).toBe(4);
    expect(out.equals(mixWavs([a, b]))).toBe(true);
    // A part whose bytes start at an odd offset in their buffer is still read correctly.
    const odd = Buffer.concat([Buffer.alloc(1), tone(500, 10)]).subarray(1);
    expect(wavData(await mixWavsAsync([odd, tone(1, 10)])).readInt16LE(18)).toBe(501);
  });

  // 2026-12-03: recordings started at the bridge, so after an IVR + ringing they were 10-20 s shorter
  // than their calls. The time before the bridge now comes first, as silence.
  it('leadMs of silence go before the mixed parts', async () => {
    const out = mixWavs([tone(100, 10), tone(200, 6)], 4);
    const d = wavData(out);
    expect(d.length).toBe(2 * 14);
    expect(out.readUInt32LE(40)).toBe(2 * 14);
    for (let i = 0; i < 4; i++) expect(d.readInt16LE(2 * i)).toBe(0);
    expect(d.readInt16LE(2 * 4)).toBe(300);
    expect(d.readInt16LE(2 * 13)).toBe(100);
    expect((await mixWavsAsync([tone(100, 10), tone(200, 6)], undefined, 4)).equals(out)).toBe(true);

    const dir = await mkdtemp(join(tmpdir(), 'spool-'));
    try {
      const puts: Buffer[] = [];
      const up = new Uploader(dir, { saveUploadedRecording: async () => {} },
        { putFile: async (_key: string, path: string) => { puts.push(await readFile(path)); } },
        pino({ level: 'silent' }));
      await up.begin('rec-l', { kind: 'recording', mediaId: '00000000-0000-4000-8000-000000000008',
        tenantId: '00000000-0000-4000-8000-000000000001', callId: null, mailboxId: null, leadMs: 500 });
      await writeFile(join(dir, 'rec-l-a.wav'), tone(100, 8000));
      await writeFile(join(dir, 'rec-l-b.wav'), tone(200, 8000));
      await up.finish('rec-l');
      for (let i = 0; i < 50 && puts.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      const pd = wavData(puts[0]!);
      expect(pd.length).toBe(2 * (4000 + 8000));
      expect(pd.readInt16LE(2 * 3999)).toBe(0);
      expect(pd.readInt16LE(2 * 4000)).toBe(300);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a finished recording with parts is mixed into <name>.wav, uploaded, and every file removed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spool-'));
    try {
      const puts: { key: string; data: Buffer }[] = [];
      const up = new Uploader(dir, { saveUploadedRecording: async () => {} },
        { putFile: async (key: string, path: string) => { puts.push({ key, data: await readFile(path) }); } },
        pino({ level: 'silent' }));
      await up.begin('rec-x', { kind: 'recording', mediaId: '00000000-0000-4000-8000-000000000009',
        tenantId: '00000000-0000-4000-8000-000000000001', callId: null, mailboxId: null });
      await writeFile(join(dir, 'rec-x-a.wav'), tone(100, 8000));
      await writeFile(join(dir, 'rec-x-b.wav'), tone(200, 8000));
      await up.finish('rec-x');
      for (let i = 0; i < 50 && puts.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(puts).toHaveLength(1);
      expect(wavData(puts[0]!.data).readInt16LE(0)).toBe(300);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
