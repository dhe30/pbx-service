import { randomUUID } from 'node:crypto';
import { chKey, onChannel, onRecordingDone, onWatched, type Subscription } from './ari/events.js';
import type { AriEvent, ChannelTransfer } from './ari/types.js';
import { ms, type Ctx } from './ctx.js';
import { metrics } from './metrics.js';
import type { CallSession, Party } from './session.js';
import { PART_SLOTS } from './uploader.js';

// A connected call: two parties in one Asterisk bridge, driven until it ends.
//
// Hold (spec §3 "Hold and transfer"): a phone holds with a re-INVITE (a=sendonly). Asterisk raises
// ChannelHold on THAT channel; we play music on hold to the OTHER party until ChannelUnhold.
// Either side may hold (staff answering a customer, or a phone that placed an outgoing call).
// Asterisk would pass hold on by itself only in a 2-party bridge; recorded calls used to have a
// third member (the bridge recorder) and a softmix bridge, which drops hold frames, so we always
// do it here.
//
// Recording (add-on): each party gets a snoop channel recording what that party says (spy=in) into
// its own part (<name>-a, <name>-b); the uploader mixes the parts into one WAV (uploader.ts). NOT the
// bridge: bridge recording made every recorded call a 3-member softmix bridge, and softmix corrupted
// Asterisk's heap under load (abort in ast_slinfactory_feed <- softmix_bridge_write_voice on a
// recorded call, 2026-11-25). One snoop with spy=both on one party held only that party's own audio
// (live 2026-11-26), hence one per party. If a party leaves in an attended transfer, its part
// continues on the party that joins (appended, same file).
// A hold from BEFORE the bridge (IVR, extension still ringing) comes from ctx.holds (hold-state.ts).
//
// Transfer: every party gets PJSIP_TRANSFER_HANDLING()=ari-only, so a REFER from a phone becomes a
// ChannelTransfer event instead of Asterisk acting on its own (Asterisk 22.1+). [VERIFY on VM]
//  - Blind (REFER to a number): we accept, drop the transferring phone, and the call flow routes
//    the remaining party to the target (extension number or external number).
//  - Attended (REFER with Replaces, after the phone held this call and called the target): Asterisk
//    resolves Replaces to our channel of the consult call. We move the consult call's other party
//    into THIS bridge and drop both of the transferring phone's legs. Kamailio keeps an account's
//    calls on one pbx node (tenant hash, B5), but not when that node is full (503 failover):
//    then the consult call is elsewhere and we join it with an INVITE carrying the same Replaces
//    (inviteReplaces(); the node that has it runs replaceParty()). 2026-11-30.
//    Neither call has to be one the phone placed: with call waiting both of the phone's legs are
//    legs we originated, and the party we take over is the OTHER call's primary (its caller).
//    That call's flow then ends without hanging it up (CallSession.primaryHandedOver).

export type ConversationEnd =
  | { reason: 'hangup'; by: string | null }
  /** Blind transfer: route `remaining` to `target` (a dial string: extension or number). */
  | { reason: 'blind_transfer'; remaining: string; target: string }
  /** Our other party was moved into another conversation (we were the consult call). */
  | { reason: 'released' };

interface ReleaseCommand {
  type: '_Release';
  channelId: string;
  done: () => void;
  /** Hang up our remaining parties only once this settles (attended transfer: see transfer()). */
  hangupAfter?: Promise<void>;
}

/** A leg that came in with INVITE/Replaces is taking `old`'s place (replaceParty). */
interface ReplaceCommand {
  type: '_Replace';
  old: string;
  neu: string;
  /** Opened in the StasisStart handler, before Asterisk's swap can raise ChannelEnteredBridge. */
  entered: Subscription<AriEvent>;
}

/** The dialog an attended transfer's Replaces names (tags as the node that has it sees them). */
export interface ReplacesRef {
  callId: string;
  toTag: string;
  fromTag: string;
}

/** Request-URI user of our INVITE with Replaces; Kamailio routes it to the pbx nodes (TO_PBX_REPLACES). */
export const REPLACES_USER = 'pbx-replaces';
export const REPLACES_HEADER_VAR = 'PJSIP_HEADER(add,Replaces)';
/** How long the other node has to take it (Kamailio tries each node, ~ms each; 2 s for a dead one). */
const REPLACES_TIMEOUT_SEC = 8;
/**
 * Rounds over the edge trunks for one INVITE with Replaces. One round was not enough with 18 pbx
 * nodes (2026-12-07, docs/incidents/2026-12-07-baseline-failures.md): Kamailio's search stops at
 * tm's max_branches (12, core default) and starts at the round-robin node, so each attempt reaches
 * only 12 of the nodes and missed the consult call ~1 in 3 times; 11 % of cross-node attended
 * transfers were declined after edge-a and edge-b ("extension N heard nothing after the transfer",
 * ~1.7/min at the peak). Each attempt starts at another node, so 3 rounds (6 attempts, ~100-200 ms
 * each) leave ~0.1 %. Rounds after the first follow only attempts that FAILED: after a timeout (a
 * node that holds the dialog but doesn't answer) no new round starts.
 */
export const REPLACES_ROUNDS = 3;
/**
 * Attended transfer: after we report the transfer's progress (transfer_progress), wait for
 * Asterisk's progress notify to finish before the phone's consult leg (and the transferring leg)
 * are hung up. At most this long; normally milliseconds.
 *
 * Asterisk 22 (res_pjsip_refer.c ari_notify, still so on master 2026-12-01) reads the Replaces
 * dialog's channel (other_session->channel = the phone's consult leg) WITHOUT a reference while it
 * builds that notify. transfer_progress only queues the notify (framehook -> serializer), so it
 * runs after our POST returns. Hanging the consult leg up meanwhile let it be freed in between:
 * Asterisk locked a freed ast_channel and the heap was corrupted (all 10 cores, 2026-11-30..12-01;
 * docs/incidents/2026-12-01-asterisk-heap-corruption.md). ari_notify ends by publishing
 * ChannelTransfer with the new state on the transferring channel, after its last use of the consult
 * leg (the event holds snapshots only), so that event is the "done" signal. Our Asterisk patch
 * (telephony/asterisk/patches/0001) removes the race on the Asterisk side too.
 */
const TRANSFER_NOTIFY_WAIT_SEC = 3;
/** Upper bound on waiting for hangupAfter (it always settles; this is a backstop). */
const HANGUP_AFTER_MAX_SEC = 10;

/** A ChannelTransfer for a REFER itself, not a progress notify we caused (state channel_*). */
function isRefer(ev: ChannelTransfer): boolean {
  return ev.state === undefined || ev.state === 'invalid';
}

export interface ConversationOptions {
  record: boolean;
  mohClass: string;
}

export class Conversation {
  readonly bridgeId = randomUUID();
  private parties: string[];
  /** Party -> it currently has the call on hold (so the other hears MOH). */
  private readonly holding = new Set<string>();
  private readonly moh = new Set<string>();
  private readonly released = new Set<string>();
  /** Set by releaseParty: the end of this conversation waits for it before hanging up its parties. */
  private hangupAfter: Promise<void> | null = null;
  private sub: Subscription<AriEvent> | null = null;
  private rec: Recording | null = null;
  /** Who each party is (for the CDR row a transfer starts). */
  private readonly who = new Map<string, Party>();

  constructor(
    private readonly ctx: Ctx,
    private readonly s: CallSession,
    a: string,
    b: string,
    private readonly opts: ConversationOptions,
  ) {
    this.parties = [a, b];
  }

  other(channelId: string): string | null {
    return this.parties.find((p) => p !== channelId) ?? null;
  }

  has(channelId: string): boolean {
    return this.parties.includes(channelId);
  }

  identify(channelId: string, party: Party): void {
    this.who.set(channelId, party);
  }

  /** The account this call belongs to (extension numbers are only unique within one account). */
  get tenantId(): string | null {
    return this.s.tenant?.id ?? null;
  }

  /** Extensions of the parties currently holding this call (their phone put it on hold). */
  holdingExtensions(): string[] {
    return [...this.holding].map((ch) => this.who.get(ch)?.extension).filter((e): e is string => !!e);
  }

  whoIs(channelId: string): Party | null {
    return this.who.get(channelId) ?? null;
  }

  /** Bridge both parties and drive the call until it ends. */
  async run(): Promise<ConversationEnd> {
    const { ctx, s } = this;
    const sub = ctx.bus.subscribe(onWatched('StasisEnd', 'ChannelDestroyed', 'ChannelHangupRequest', 'ChannelHold', 'ChannelUnhold', 'ChannelTransfer'));
    this.sub = sub as Subscription<AriEvent>;
    for (const p of this.parties) {
      sub.watch(chKey(p));
      ctx.conversations.set(p, this);
    }
    let end: ConversationEnd = { reason: 'hangup', by: null };
    try {
      await ctx.ari.createBridge(this.bridgeId);
      await ctx.ari.addToBridge(this.bridgeId, this.parties);
      await Promise.all(this.parties.map((p) => this.enableAriTransfer(p)));
      if (this.opts.record) await this.startRecording();
      // A party may have held before we bridged (caller in the IVR or while the extension rang):
      // its ChannelHold came before our subscription. Apply that state now; holds and resumes from
      // here on arrive as events (already queued ones included), and setHold() ignores repeats.
      for (const p of this.parties) if (ctx.holds.isHeld(p)) await this.setHold(p, true);

      for (;;) {
        const ev = (await sub.next()) as AriEvent | ReleaseCommand | ReplaceCommand | null;
        if (!ev) break;
        if (ev.type === '_Release') {
          this.hangupAfter = ev.hangupAfter ?? null;
          await this.release(ev.channelId);
          ev.done();
          end = { reason: 'released' };
          break;
        }
        if (ev.type === '_Replace') {
          await this.replaced(ev);
          continue;
        }
        const ch = 'channel' in ev ? ev.channel.id : ev.type === 'ChannelTransfer' ? ev.referred_by.source_channel.id : null;
        if (!ch || !this.parties.includes(ch)) continue;
        if (ev.type === 'ChannelHold' || ev.type === 'ChannelUnhold') {
          await this.setHold(ch, ev.type === 'ChannelHold');
          continue;
        }
        if (ev.type === 'ChannelTransfer') {
          // Our own transfer_progress comes back as ChannelTransfer(state channel_*): not a REFER.
          if (!isRefer(ev)) continue;
          const r = await this.transfer(ev);
          if (r) {
            end = r;
            break;
          }
          continue;
        }
        // StasisEnd / ChannelHangupRequest / ChannelDestroyed of a party: the conversation is over.
        end = { reason: 'hangup', by: ch };
        break;
      }
    } finally {
      sub.close();
      this.sub = null;
      for (const p of this.parties) if (ctx.conversations.get(p) === this) ctx.conversations.delete(p);
      for (const p of [...this.holding]) this.holding.delete(p);
      if (this.rec) await this.finishRecording(true);
      if (this.hangupAfter) {
        let t: NodeJS.Timeout | undefined;
        await Promise.race([this.hangupAfter, new Promise<void>((r) => (t = setTimeout(r, ms(ctx, HANGUP_AFTER_MAX_SEC))))]);
        clearTimeout(t);
      }
      const keep = end.reason === 'blind_transfer' ? end.remaining : null;
      for (const p of this.parties) {
        if (p === keep || this.released.has(p)) continue;
        await ctx.ari.hangupQuietly(p).catch(() => {});
      }
      if (keep) {
        await ctx.ari.stopMoh(keep).catch(() => {});
        await ctx.ari.removeFromBridge(this.bridgeId, [keep]).catch(() => {});
      }
      await ctx.ari.destroyBridge(this.bridgeId).catch(() => {});
    }
    return end;
  }

  /**
   * Called by ANOTHER conversation during an attended transfer: hand `channelId` over (stop
   * driving it, don't hang it up) and end this conversation (the transferring phone's leg here is
   * hung up). Resolves once the channel is out of our bridge.
   */
  releaseParty(channelId: string, hangupAfter?: Promise<void>): Promise<void> {
    return new Promise((done) => {
      const cmd: ReleaseCommand = { type: '_Release', channelId, done, hangupAfter };
      if (this.sub) (this.sub as unknown as { push(e: unknown): void }).push(cmd);
      else done();
    });
  }

  private async release(channelId: string): Promise<void> {
    const { ctx, s } = this;
    this.released.add(channelId);
    if (channelId === s.primary) {
      // The party handed over is the channel our call flow routes (e.g. the caller of the second
      // call a phone answered, call waiting). Our flow must not hang it up when it ends, and our
      // main leg lasts until that channel really ends (incoming toll-free is billed per minute).
      s.primaryHandedOver = true;
      if (s.main && !s.main.endedAt && !ctx.legs.isTracked(channelId) && !ctx.legs.tracksDraft(s.main)) {
        ctx.legs.track(channelId, s.main, s);
      }
    }
    await this.ctx.ari.stopMoh(channelId).catch(() => {});
    await this.ctx.ari.removeFromBridge(this.bridgeId, [channelId]).catch(() => {});
    if (this.ctx.conversations.get(channelId) === this) this.ctx.conversations.delete(channelId);
  }

  private async enableAriTransfer(channelId: string): Promise<void> {
    await this.ctx.ari
      .setChannelVar(channelId, 'PJSIP_TRANSFER_HANDLING()', 'ari-only')
      .catch((err) => this.s.log.warn({ err, channelId }, 'could not enable ARI transfer handling'));
  }

  private async setHold(holder: string, held: boolean): Promise<void> {
    const other = this.other(holder);
    if (!other) return;
    if (held === this.holding.has(holder)) return;
    if (held) {
      this.holding.add(holder);
      metrics.callsOnHold.inc();
      metrics.holdsTotal.inc();
      this.s.log.info({ holder }, 'hold: music on hold to the other party');
      this.moh.add(other);
      await this.ctx.ari.startMoh(other, this.opts.mohClass).catch((err) => this.s.log.warn({ err }, 'could not start music on hold'));
    } else {
      this.holding.delete(holder);
      metrics.callsOnHold.dec();
      this.s.log.info({ holder }, 'unhold');
      this.moh.delete(other);
      await this.ctx.ari.stopMoh(other).catch((err) => this.s.log.warn({ err }, 'could not stop music on hold'));
    }
  }

  private clearHoldOf(channelId: string): void {
    if (this.holding.delete(channelId)) metrics.callsOnHold.dec();
  }

  /** Handle a REFER from one of our parties. Returns how the conversation ends, or null to continue. */
  private async transfer(ev: ChannelTransfer): Promise<ConversationEnd | null> {
    const { ctx, s } = this;
    const transferer = ev.referred_by.source_channel.id;
    const remaining = this.other(transferer);
    if (!remaining) return null;
    const replacesCh = ev.refer_to.destination_channel?.id;
    const consult = replacesCh ? ctx.conversations.get(replacesCh) : undefined;

    if (replacesCh && consult && consult !== this) {
      // ---- attended: the consult call's other party joins our remaining party ----
      const target = consult.other(replacesCh);
      if (!target) return null;
      metrics.transfersTotal.inc({ kind: 'attended' });
      s.log.info({ transferer, remaining, target }, 'attended transfer');
      // The consult conversation ends and hangs up the phone's consult leg (the REFER's Replaces
      // dialog), but only once Asterisk's notify of our transfer_progress is done: see
      // TRANSFER_NOTIFY_WAIT_SEC (Asterisk heap corruption when the two race).
      let reported!: () => void;
      const hangupAfter = new Promise<void>((r) => (reported = r));
      try {
        await consult.releaseParty(target, hangupAfter);
        // The consult call keeps its own rows (the phone's call to the target, ended now).
        await this.joinTarget(transferer, remaining, target, consult.whoIs(target), reported);
      } finally {
        reported(); // also when joining failed: never keep the consult leg up for nothing
      }
      return null; // keep driving the joined call
    }

    // ---- attended, but the consult call is on another pbx node ----
    // Asterisk could not resolve Replaces to a local channel (an account's calls split across
    // nodes when one is full, 503 failover). Treating it as blind rang the target AGAIN while it
    // was still in the consult call: it never heard the caller and stayed on the transferring
    // phone (live 2026-11-30, tickets "did not hear the caller after the transfer").
    // So we do what a phone would do with that REFER (RFC 5589): send an INVITE with the same
    // Replaces. Kamailio offers it to each pbx node until the one holding the consult call takes it
    // (the others answer 481); there the leg replaces the transferring phone's consult leg, so the
    // target is connected to that leg and through it to our remaining party (replaceParty() on the
    // other node). If no node takes it, decline: the phone keeps both calls (caller held, consult
    // up), as after any failed transfer.
    if (!replacesCh && hasReplaces(ev)) {
      const rep = replacesOf(ev);
      const leg = rep ? await this.inviteReplaces(rep, remaining) : null;
      if (leg) {
        metrics.transfersTotal.inc({ kind: 'attended_remote' });
        const target = referTarget(ev);
        s.log.info({ transferer, remaining, target, leg, replaces: rep!.callId }, 'attended transfer: joined the consult call on another pbx node');
        await this.joinTarget(transferer, remaining, leg, target ? { extension: target, number: target } : null);
        return null;
      }
      metrics.transfersTotal.inc({ kind: 'attended_remote_declined' });
      s.log.warn(
        { transferer, remaining, replaces: ev.refer_to.requested_destination.protocol_id },
        'attended transfer: consult call is on another pbx node and no node took the INVITE with Replaces, declined',
      );
      await ctx.ari.transferProgress(transferer, 'channel_declined').catch(() => {});
      return null;
    }

    // ---- blind (or a local Replaces that isn't a connected call: treat its target as blind) ----
    const target = referTarget(ev);
    if (!target) {
      await ctx.ari.transferProgress(transferer, 'channel_declined').catch(() => {});
      return null;
    }
    metrics.transfersTotal.inc({ kind: 'blind' });
    s.log.info({ transferer, remaining, target }, 'blind transfer');
    this.clearHoldOf(transferer);
    if (s.primary === transferer) s.rebind(remaining);
    if (ctx.conversations.get(remaining) === this) ctx.conversations.delete(remaining);
    await ctx.ari.transferProgress(transferer, 'channel_answered').catch(() => {});
    return { reason: 'blind_transfer', remaining, target };
  }

  /**
   * Attended transfer, last step: `target` (the consult call's other party, or the leg that
   * replaced the consult call on another node) takes the transferring phone's place in our bridge.
   */
  private async joinTarget(
    transferer: string,
    remaining: string,
    target: string,
    targetIs: Party | null,
    onProgressReported?: () => void,
  ): Promise<void> {
    const { ctx, s } = this;
    this.clearHoldOf(transferer);
    // Rebind first so the transferring phone hanging up doesn't end this call flow.
    if (s.primary === transferer) {
      s.rebind(remaining);
      s.primaryParty = this.whoIs(remaining) ?? s.primaryIs;
    }
    this.parties = [remaining, target];
    if (targetIs) this.who.set(target, targetIs);
    // The target's own CDR row from now on (main row: who answered before the transfer).
    s.beginTransferLeg(new Date(), targetIs, true);
    ctx.conversations.set(target, this);
    if (ctx.conversations.get(transferer) === this) ctx.conversations.delete(transferer);
    this.sub?.unwatch(chKey(transferer));
    this.sub?.watch(chKey(target));
    // The transferring phone leaves and the music stops BEFORE the target joins: joining first
    // put the target in a 3-way bridge with the transferring phone (live 2026-11-24, Hussain
    // Notary: "225 heard the transferring extension for 3.0 s and the caller for 0.9 s").
    await ctx.ari.removeFromBridge(this.bridgeId, [transferer]).catch(() => {});
    for (const p of [remaining, target]) {
      if (this.moh.delete(p)) await ctx.ari.stopMoh(p).catch(() => {});
    }
    await ctx.ari.addToBridge(this.bridgeId, [target]);
    await this.enableAriTransfer(target);
    // Subscribe before the POST: the notify can be published before it returns.
    const notified = ctx.bus.subscribe(onChannel(transferer, 'ChannelTransfer'));
    try {
      await ctx.ari.transferProgress(transferer, 'channel_answered');
      const deadline = Date.now() + ms(ctx, TRANSFER_NOTIFY_WAIT_SEC);
      for (;;) {
        const left = deadline - Date.now();
        const ev = left > 0 ? await notified.next({ timeoutMs: left }) : null;
        if (!ev) {
          s.log.warn({ transferer }, 'attended transfer: no transfer progress notify from Asterisk in time; hanging up anyway');
          break;
        }
        if (ev.state === 'channel_answered') break;
      }
    } catch (err) {
      // The POST failed (channel gone): Asterisk queued no notify.
      s.log.warn({ err, transferer }, 'attended transfer: transfer_progress failed');
    } finally {
      notified.close();
    }
    onProgressReported?.();
    await ctx.ari.hangupQuietly(transferer).catch(() => {});
    // The part that recorded the phone that just left continues on the party that joined.
    await this.movePart(transferer, target);
  }

  /** The recording part that followed `from` continues on `to` (same file, appended). */
  private async movePart(from: string, to: string): Promise<void> {
    const part = this.rec?.parts.find((p) => p.target === from);
    if (!this.rec || !part) return;
    const rec = this.rec;
    await this.stopPart(rec.name, part);
    rec.parts = rec.parts.filter((p) => p !== part);
    const moved = await this.startPart(rec.name, part.slot, to, true);
    if (moved) rec.parts.push(moved);
  }

  /**
   * INVITE with Replaces toward the pbx node that has the consult call (Kamailio route
   * TO_PBX_REPLACES tries each node; 481 = not this one). Resolves with our answered leg, or null
   * when no node took it in time. The trunks (edges) are tried in turn, up to REPLACES_ROUNDS times
   * each while attempts fail fast (each one is offered to up to 12 nodes, from another start node).
   */
  private async inviteReplaces(rep: ReplacesRef, remaining: string): Promise<string | null> {
    const { ctx, s } = this;
    const attempts = Array.from({ length: REPLACES_ROUNDS }, () => ctx.cfg.TRUNKS).flat();
    for (const [i, trunk] of attempts.entries()) {
      const leg = randomUUID();
      const sub = ctx.bus.subscribe(onChannel(leg, 'StasisStart', 'ChannelDestroyed'));
      try {
        await ctx.ari.originate({
          endpoint: `PJSIP/${REPLACES_USER}@${trunk}`,
          channelId: leg,
          appArgs: `outbound:${s.primary}`,
          callerId: s.ringCallerId,
          timeout: Math.ceil(REPLACES_TIMEOUT_SEC),
          originator: remaining,
          variables: {
            [REPLACES_HEADER_VAR]: `${rep.callId};to-tag=${rep.toTag};from-tag=${rep.fromTag}`,
            // Same tag as ring legs (ring.ts LEG_HEADER_VAR): the edge logs it next to the leg's Call-ID.
            'PJSIP_HEADER(add,X-PBX-Leg)': leg,
          },
        });
        const ev = await sub.next({ timeoutMs: ms(ctx, REPLACES_TIMEOUT_SEC) });
        if (ev?.type === 'StasisStart') {
          if (i > 0) s.log.info({ trunk, leg, attempt: i + 1 }, 'INVITE with Replaces taken on a retry');
          return leg;
        }
        s.log.warn({ trunk, leg, attempt: i + 1, cause: ev?.type === 'ChannelDestroyed' ? ev.cause : 'timeout' }, 'INVITE with Replaces not taken');
        await ctx.ari.hangupQuietly(leg).catch(() => {});
        // Timed out (a node that holds the dialog but doesn't answer): finish the first round over
        // the edges, as before, but don't start another.
        if (!ev && i >= ctx.cfg.TRUNKS.length - 1) return null;
      } catch (err) {
        s.log.warn({ err, trunk }, 'INVITE with Replaces: originate failed');
      } finally {
        sub.close();
      }
    }
    return null;
  }

  /**
   * Called from the StasisStart of `neu`, a leg that entered this Asterisk with an INVITE carrying
   * Replaces for our party `old` (an attended transfer completed on ANOTHER pbx node, which holds
   * the call being transferred). Asterisk swaps `neu` into our bridge itself (stasis bridge push,
   * right after StasisStart); we follow: `neu` becomes the party, `old` (the transferring phone's
   * consult leg) is hung up, as RFC 3891 asks of the UA that accepted the Replaces.
   * Must be called synchronously from the event handler, so ChannelEnteredBridge isn't missed.
   */
  replaceParty(old: string, neu: string): void {
    const entered = this.ctx.bus.subscribe(onChannel(neu, 'ChannelEnteredBridge', 'StasisEnd', 'ChannelDestroyed')) as unknown as Subscription<AriEvent>;
    const cmd: ReplaceCommand = { type: '_Replace', old, neu, entered };
    if (this.sub) (this.sub as unknown as { push(e: unknown): void }).push(cmd);
    else {
      entered.close();
      void this.ctx.ari.hangupQuietly(neu).catch(() => {});
    }
  }

  private async replaced(cmd: ReplaceCommand): Promise<void> {
    const { ctx, s } = this;
    const { old, neu, entered } = cmd;
    try {
      if (!this.parties.includes(old)) {
        s.log.warn({ old, neu }, 'INVITE with Replaces for a channel no longer in this call; hanging up the new leg');
        await ctx.ari.hangupQuietly(neu).catch(() => {});
        return;
      }
      const ev = await entered.next({ timeoutMs: 2000 });
      if (ev && ev.type !== 'ChannelEnteredBridge') return; // the new leg is already gone
      if (!ev) {
        // Asterisk didn't swap it in (yet): do it ourselves.
        s.log.warn({ old, neu }, 'replacing leg did not enter the bridge by itself; adding it');
        await ctx.ari.removeFromBridge(this.bridgeId, [old]).catch(() => {});
        await ctx.ari.addToBridge(this.bridgeId, [neu]);
      }
    } finally {
      entered.close();
    }
    metrics.transfersTotal.inc({ kind: 'attended_remote_in' });
    s.log.info({ old, neu }, 'attended transfer from another pbx node: consult leg replaced');
    if (this.holding.has(old)) {
      this.clearHoldOf(old);
      const other = this.other(old);
      if (other && this.moh.delete(other)) await ctx.ari.stopMoh(other).catch(() => {});
    }
    this.moh.delete(old);
    this.parties = this.parties.map((p) => (p === old ? neu : p));
    this.who.delete(old);
    // The new leg is now what this call flow routes (the old one is hung up next).
    if (s.primary === old) s.rebind(neu);
    if (ctx.conversations.get(old) === this) ctx.conversations.delete(old);
    ctx.conversations.set(neu, this);
    this.sub?.unwatch(chKey(old));
    this.sub?.watch(chKey(neu));
    await this.enableAriTransfer(neu);
    await ctx.ari.hangupQuietly(old).catch(() => {});
    await this.movePart(old, neu);
  }

  /** Record the call: one snoop per party, each into its own part of the same recording. */
  private async startRecording(): Promise<void> {
    const { ctx, s } = this;
    if (!s.tenant) return;
    const mediaId = randomUUID();
    const name = `rec-${mediaId}`;
    // The recording starts at the bridge, but the call was answered when we answered it (IVR,
    // ringing the extension: often 10-20 s earlier). Customers compare a recording with the call it
    // belongs to by its length and timing, so the file gets that time as leading silence and lasts
    // as long as the call. A call already blind-transferred keeps starting at its new bridge.
    const answeredAt = s.transferLeg ? null : s.main?.answeredAt;
    const leadMs = answeredAt ? Math.max(0, Date.now() - answeredAt.getTime()) : 0;
    await ctx.uploader.begin(name, { kind: 'recording', mediaId, tenantId: s.tenant.id, callId: s.callId, mailboxId: null, leadMs });
    const rec: Recording = { name, parts: [] };
    for (let i = 0; i < this.parties.length && i < PART_SLOTS.length; i++) {
      const part = await this.startPart(name, PART_SLOTS[i]!, this.parties[i]!, false);
      if (part) rec.parts.push(part);
    }
    if (rec.parts.length) this.rec = rec;
    else await ctx.uploader.abandon(name);
  }

  /**
   * Record what `target` says (snoop spy=in) into part `slot` of recording `name`. `append`: continue
   * that part (an attended transfer replaced the party it recorded). null when it could not start.
   */
  private async startPart(name: string, slot: string, target: string, append: boolean): Promise<RecordingPart | null> {
    const { ctx, s } = this;
    const partName = `${name}-${slot}`;
    const snoopId = randomUUID();
    // Both subscriptions before the actions: the snoop enters Stasis asynchronously, and the
    // recording ends by itself (RecordingFinished) if the watched party hangs up first.
    const started = ctx.bus.subscribe(onChannel(snoopId, 'StasisStart', 'ChannelDestroyed'));
    const done = ctx.bus.subscribe(onRecordingDone(partName));
    try {
      await ctx.ari.snoop(target, snoopId, 'in');
      const ev = await started.next({ timeoutMs: 3000 });
      if (ev?.type !== 'StasisStart') throw new Error(`snoop channel did not enter Stasis (${ev?.type ?? 'timeout'})`);
      await ctx.ari.recordChannel(snoopId, {
        name: partName,
        maxDurationSeconds: 0, // 0 = no limit
        maxSilenceSeconds: 0,
        beep: false,
        terminateOn: 'none',
        ifExists: append ? 'append' : 'overwrite',
      });
      return { slot, snoopId, target, done: done as Subscription<AriEvent> };
    } catch (err) {
      s.log.error({ err, target, slot }, 'could not start call recording');
      done.close();
      await ctx.ari.hangupQuietly(snoopId).catch(() => {});
      return null;
    } finally {
      started.close();
    }
  }

  /** Stop one part and its snoop channel (waits for Asterisk to close the file). */
  private async stopPart(name: string, p: RecordingPart): Promise<void> {
    try {
      await this.ctx.ari.stopRecording(`${name}-${p.slot}`).catch(() => {});
      const ev = await p.done.next({ timeoutMs: 5000 });
      await this.ctx.ari.hangupQuietly(p.snoopId).catch(() => {});
      // Without the event the file may still be open; the uploader's stale-file sweep handles it.
      if (!ev) this.s.log.warn({ name, slot: p.slot }, 'no RecordingFinished event; leaving recording to the sweep');
    } finally {
      p.done.close();
    }
  }

  /** Stop every part. `file`: hand the recording to the uploader (call over), which mixes the parts. */
  private async finishRecording(file: boolean): Promise<void> {
    const r = this.rec;
    if (!r) return;
    this.rec = null;
    await Promise.all(r.parts.map((p) => this.stopPart(r.name, p)));
    if (file) await this.ctx.uploader.finish(r.name);
  }
}

interface Recording {
  name: string;
  parts: RecordingPart[];
}

interface RecordingPart {
  /** 'a' / 'b': the file <name>-<slot>.wav. */
  slot: string;
  /** The snoop channel being recorded. */
  snoopId: string;
  /** The party it watches. */
  target: string;
  done: Subscription<AriEvent>;
}

/**
 * Did the REFER carry Replaces (attended transfer)? Asterisk 22.11 (res_pjsip_refer.c) puts the
 * Replaces Call-ID in protocol_id and its tags as "from"/"to" params, also when that dialog is not
 * on this Asterisk (then destination_channel is absent). A blind REFER has neither param.
 */
export function hasReplaces(ev: ChannelTransfer): boolean {
  const d = ev.refer_to.requested_destination;
  const names = new Set((d.additional_protocol_params ?? []).map((p) => p.parameter_name.toLowerCase()));
  return (names.has('from') && names.has('to')) || /[?&;]replaces=/i.test(d.destination ?? '');
}

/**
 * The dialog a REFER's Replaces names, as Asterisk 22.11 reports it: Call-ID in protocol_id,
 * tags as "to"/"from" params. Passed on unchanged in our INVITE's Replaces header: the phone wrote
 * them for the UA that holds that dialog (the other node's Asterisk), which is where it goes.
 */
export function replacesOf(ev: ChannelTransfer): ReplacesRef | null {
  const d = ev.refer_to.requested_destination;
  const param = (name: string) => d.additional_protocol_params?.find((p) => p.parameter_name.toLowerCase() === name)?.parameter_value;
  const toTag = param('to');
  const fromTag = param('from');
  if (!d.protocol_id || !toTag || !fromTag) return null;
  return { callId: d.protocol_id, toTag, fromTag };
}

/** The dial string a REFER points at: user part of the Refer-To URI, without parameters. */
export function referTarget(ev: ChannelTransfer): string | null {
  const raw = ev.refer_to.requested_destination?.destination?.trim();
  if (!raw) return null;
  let s = raw.replace(/^<|>$/g, '');
  const m = /^sips?:([^@;?>]+)/i.exec(s);
  if (m) s = m[1]!;
  s = decodeURIComponent(s.split(/[;?]/)[0]!);
  return s || null;
}
