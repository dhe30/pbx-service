import { readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mediaObjectKey } from '@pbx/shared';
import type { Logger } from './log.js';
import { metrics } from './metrics.js';
import type { ObjectStore } from './object-store.js';
import type { Repo } from './repo.js';
import { mixWavsAsync, wavDurationMs } from './wav.js';

// Moves finished recordings from Asterisk's local spool to the object store + DB.
//
// Crash safety: before a recording starts, a sidecar `<name>.meta.json` is written next to where
// Asterisk will write `<name>.wav`. The sidecar carries everything needed to file the recording,
// so after a crash the startup sweep can still upload it. Local files are deleted only after both
// the upload and the DB insert succeeded; until then the sweep keeps retrying every minute.
//
// A call recording is written as one file per party (`<name>-a.wav`, `<name>-b.wav`, each the snoop
// of what that party says; conversation.ts). When it is finished they are mixed into `<name>.wav`
// here, then uploaded like any other recording. Voicemail is a single `<name>.wav`.

export interface SpoolMeta {
  kind: 'voicemail' | 'recording';
  mediaId: string;
  tenantId: string;
  callId: string | null;
  mailboxId: string | null;
  /** Voicemail: who left it (voicemails.caller_number). */
  callerNumber?: string | null;
  /**
   * Call recording: how long the call had been answered when the recording started (IVR, ringing
   * the extension). The mixed file starts with that much silence, so it is as long as the call and
   * its audio sits at the call's own time offsets (conversation.ts startRecording).
   */
  leadMs?: number;
  createdAt: string;
  /** Set when ARI reported RecordingFinished. */
  ready: boolean;
}

const META_SUFFIX = '.meta.json';
/** A not-ready recording whose wav hasn't been written for this long is finished (the app died mid-call). */
const STALE_MS = 2 * 60_000;
/** A sidecar with no wav after this long belongs to a recording that never started. */
const ORPHAN_MS = 10 * 60_000;
/** Per-party parts of a call recording (conversation.ts records one snoop per party). */
export const PART_SLOTS = ['a', 'b'] as const;
/** Voicemails shorter than this are hang-ups at the beep; drop them. */
const MIN_VOICEMAIL_MS = 1000;
const SWEEP_INTERVAL_MS = 60_000;
/**
 * Recordings this node mixes + uploads at once, counting both calls that just ended and retries.
 * More wait their turn (first come, first served), so slow storage isn't given more work at once.
 */
export const MAX_UPLOADS = 4;
/** Of those, how many a retry sweep may use; the rest stay free for calls that just ended. */
export const SWEEP_UPLOADS = 2;
/**
 * Stop waiting for the DB save after this long and free the upload slot. Longer than the save's own
 * statement_timeout (repo.ts): this is for a connection that never answers (DB proxy timeout: 1 h).
 */
const SAVE_TIMEOUT_MS = 30_000;

type SpoolState = 'recording' | 'upload' | 'drop';

/**
 * What to do with a spooled recording: still being written, ready to upload, or drop (no audio
 * file). A recording is finished when ARI said so (ready) or its wav stopped growing for STALE_MS
 * (the app died mid-call).
 */
function spoolState(meta: SpoolMeta, wav: { mtimeMs: number } | null, now: number): SpoolState {
  if (!wav) return meta.ready || now - Date.parse(meta.createdAt) > ORPHAN_MS ? 'drop' : 'recording';
  if (!meta.ready && now - wav.mtimeMs < STALE_MS) return 'recording';
  return 'upload';
}

/** Reject after `ms`; `p` itself keeps running. */
async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class Uploader {
  private readonly inFlight = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;
  private active = 0;
  /** Uploads waiting for one of the MAX_UPLOADS slots, oldest first. */
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly spoolDir: string,
    private readonly repo: Pick<Repo, 'saveUploadedRecording'>,
    private readonly store: Pick<ObjectStore, 'putFile'>,
    private readonly log: Logger,
    private readonly saveTimeoutMs = SAVE_TIMEOUT_MS,
  ) {}

  /** Write the sidecar. Call BEFORE asking Asterisk to start recording `name`. */
  async begin(name: string, meta: Omit<SpoolMeta, 'createdAt' | 'ready'>): Promise<void> {
    await this.writeMeta(name, { ...meta, createdAt: new Date().toISOString(), ready: false });
  }

  /** Recording finished: mark ready and upload now (the sweep retries on failure). */
  async finish(name: string): Promise<void> {
    try {
      const meta = await this.readMeta(name);
      await this.writeMeta(name, { ...meta, ready: true });
    } catch (err) {
      this.log.warn({ err, name }, 'could not mark recording ready; sweep will pick it up');
    }
    void this.process(name);
  }

  /** Recording never started (e.g. caller hung up first): drop the sidecar. */
  async abandon(name: string): Promise<void> {
    await unlink(this.metaPath(name)).catch(() => {});
    await unlink(this.wavPath(name)).catch(() => {});
    for (const p of this.partPaths(name)) await unlink(p).catch(() => {});
  }

  /**
   * The recording's audio as far as it exists: `<name>.wav`, else its per-party parts (newest write,
   * total size). null = no audio file yet.
   */
  private async audio(name: string): Promise<{ mtimeMs: number; size: number; parts: string[] } | null> {
    const whole = await stat(this.wavPath(name)).catch(() => null);
    if (whole) return { mtimeMs: whole.mtimeMs, size: whole.size, parts: [] };
    const parts: string[] = [];
    let mtimeMs = 0;
    let size = 0;
    for (const p of this.partPaths(name)) {
      const st = await stat(p).catch(() => null);
      if (!st) continue;
      parts.push(p);
      mtimeMs = Math.max(mtimeMs, st.mtimeMs);
      size = Math.max(size, st.size);
    }
    return parts.length ? { mtimeMs, size, parts } : null;
  }

  /** Mix the per-party parts into `<name>.wav` after `leadMs` of silence (written aside, then renamed), then delete them. */
  private async mixParts(name: string, parts: string[], leadMs: number): Promise<void> {
    const inputs = await Promise.all(parts.map((p) => readFile(p)));
    const tmp = `${this.wavPath(name)}.tmp`;
    await writeFile(tmp, await mixWavsAsync(inputs, undefined, (leadMs * 8000) / 1000));
    await rename(tmp, this.wavPath(name));
    for (const p of parts) await unlink(p).catch(() => {});
  }

  start(): void {
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep(): Promise<void> {
    let names: string[];
    try {
      names = (await readdir(this.spoolDir)).filter((f) => f.endsWith(META_SUFFIX)).map((f) => f.slice(0, -META_SUFFIX.length));
    } catch (err) {
      this.log.error({ err, dir: this.spoolDir }, 'cannot read spool dir');
      return;
    }
    // Every time, or the alert would go blind during a long sweep. Returns the upload order.
    const ordered = await this.updateGauges(names);
    // One sweep at a time. Until 2026-12-03 each minute started another one beside those still
    // running, so slow storage got one more simultaneous upload every minute.
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const queue = ordered.values(); // shared: each worker takes the next name
      const worker = async () => {
        for (const name of queue) await this.process(name);
      };
      await Promise.all(Array.from({ length: SWEEP_UPLOADS }, worker));
    } finally {
      this.sweeping = false;
    }
  }

  private async takeSlot(): Promise<void> {
    if (this.active < MAX_UPLOADS) this.active++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve)); // gets a finished upload's slot
  }

  private freeSlot(): void {
    const next = this.waiting.shift();
    if (next) next(); // hand the slot over: `active` stays the same
    else this.active--;
  }

  /**
   * Backlog = finished recordings not uploaded yet, NOT every sidecar: recordings of calls in
   * progress are counted separately, or a busy node looks stuck while every upload succeeds.
   * Waiting time counts from the wav's last write (about when the recording ended).
   *
   * Returns the spooled names in upload order: voicemails first (a caller's message is invisible on
   * the web and on *98 until it is filed), then oldest first. On 2026-12-03 a 15k backlog swept in
   * directory order kept 1,690 voicemails waiting up to 3 h behind newer call recordings.
   */
  private async updateGauges(names: string[]): Promise<string[]> {
    const now = Date.now();
    let waiting = 0;
    let recording = 0;
    let oldest = now;
    const order: { name: string; voicemail: boolean; at: number }[] = [];
    for (const name of names) {
      const meta = await this.readMeta(name).catch(() => null);
      if (!meta) continue;
      const wav = await this.audio(name);
      const state = spoolState(meta, wav, now);
      if (state === 'recording') recording++;
      else if (state === 'upload') {
        waiting++;
        oldest = Math.min(oldest, wav!.mtimeMs);
      }
      order.push({ name, voicemail: meta.kind === 'voicemail', at: Date.parse(meta.createdAt) || 0 });
    }
    metrics.uploadBacklog.set(waiting);
    metrics.recordingsInProgress.set(recording);
    metrics.uploadOldestWaiting.set(Math.max(0, Math.round((now - oldest) / 1000)));
    order.sort((a, b) => Number(b.voicemail) - Number(a.voicemail) || a.at - b.at);
    return order.map((o) => o.name);
  }

  private async process(name: string): Promise<void> {
    if (this.inFlight.has(name)) return;
    this.inFlight.add(name); // before waiting for a slot, so a sweep can't queue it a second time
    await this.takeSlot();
    let pendingSave: Promise<void> | null = null;
    try {
      let meta: SpoolMeta;
      try {
        meta = await this.readMeta(name);
      } catch {
        return; // already processed by a concurrent run, or unreadable (logged by sweep later)
      }
      const audio = await this.audio(name);
      const state = spoolState(meta, audio, Date.now());
      if (state === 'drop') {
        this.log.warn({ name }, 'recording has no audio file; dropping');
        await this.abandon(name);
        return;
      }
      if (state === 'recording' || !audio) return; // still recording (or about to start)
      if (audio.parts.length) await this.mixParts(name, audio.parts, meta.leadMs ?? 0);
      const wav = await stat(this.wavPath(name));

      const durationMs = wavDurationMs(wav.size);
      if (meta.kind === 'voicemail' && durationMs < MIN_VOICEMAIL_MS) {
        this.log.info({ name, durationMs }, 'voicemail too short; dropping');
        await this.abandon(name);
        return;
      }

      const objectKey = mediaObjectKey(meta.tenantId, meta.kind, meta.mediaId);
      await this.store.putFile(objectKey, this.wavPath(name));
      pendingSave = this.repo.saveUploadedRecording({ ...meta, objectKey, durationMs });
      await withTimeout(pendingSave, this.saveTimeoutMs, 'saving the recording in the DB');
      pendingSave = null;
      await unlink(this.wavPath(name));
      await unlink(this.metaPath(name));
      metrics.uploadsTotal.inc({ result: 'ok' });
      this.log.info({ name, objectKey, durationMs }, 'recording uploaded');
    } catch (err) {
      metrics.uploadsTotal.inc({ result: 'error' });
      this.log.warn({ err, name }, 'upload failed; will retry on next sweep');
    } finally {
      this.freeSlot();
      // A save we stopped waiting for still holds a DB connection: retry this recording only once it
      // has ended, or every sweep would tie up one more (the calls use the same pool). The retry
      // repeats the save, which is idempotent.
      const done = () => void this.inFlight.delete(name);
      if (pendingSave) void pendingSave.then(done, done);
      else done();
    }
  }

  private wavPath(name: string): string {
    return join(this.spoolDir, `${name}.wav`);
  }

  private partPaths(name: string): string[] {
    return PART_SLOTS.map((slot) => join(this.spoolDir, `${name}-${slot}.wav`));
  }

  private metaPath(name: string): string {
    return join(this.spoolDir, `${name}${META_SUFFIX}`);
  }

  private async readMeta(name: string): Promise<SpoolMeta> {
    return JSON.parse(await readFile(this.metaPath(name), 'utf8')) as SpoolMeta;
  }

  private async writeMeta(name: string, meta: SpoolMeta): Promise<void> {
    const tmp = `${this.metaPath(name)}.tmp`;
    await writeFile(tmp, JSON.stringify(meta));
    await rename(tmp, this.metaPath(name));
  }
}
