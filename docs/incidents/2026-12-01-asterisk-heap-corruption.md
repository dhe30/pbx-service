# 2026-11-16..12-01: Asterisk heap-corruption aborts = res_pjsip_refer `ari_notify` use-after-free

## Summary

From 2026-11-16 the pbx nodes' Asterisk aborted every few hours under load with
`malloc(): unsorted double linked list corrupted` (sometimes SIGSEGV in `malloc_consolidate`).
Each abort dropped every call on that node (up to ~2,300 failures/min at peak). The backtraces of
the aborting thread pointed all over the place (audiohook/slinfactory, the MOH file reader, the
bridge frame queue, RTP teardown, the snoop hangup), because glibc only notices the damage later.

**Root cause (all 10 core dumps):** Asterisk's ARI-controlled REFER handling
(`res_pjsip_refer.c` `ari_notify()`, used because we set `PJSIP_TRANSFER_HANDLING()=ari-only`)
passes `state->other_session->channel` (the channel of the dialog named in the REFER's
`Replaces`, i.e. the transferring phone's consult leg) to `ast_refer_notify_transfer_request()`.
That pointer is **not a reference**: chan_pjsip's hangup clears it and the channel can be freed
right after. `ari_notify()` runs on the **transferer's** serializer when the ARI app reports the
transfer's progress (`POST /channels/{id}/transfer_progress`). If the consult leg is being hung up
at that moment, `ast_ari_transfer_message_create()` / `ast_bridge_transfer_acquire_bridge()` lock a
**freed** `ast_channel`. `pthread_mutex_lock()` writes `__lock = 2` into the first 4 bytes of the
freed chunk (glibc's free-list `fd` pointer) and then waits forever; the next malloc/free that walks
that list aborts.

Our ARI app made the race likely: an attended transfer ended the consult conversation (which
hangs the phone's consult leg up) and then immediately posted `transfer_progress`.

Unfixed upstream as of 2026-12-01 (`ari_notify()` is identical on the 22 branch and master).

## Evidence

Every core was analysed with glibc debug symbols (`libc6-dbg`) and a gdb script that walks the
aborting arena's unsorted bin to the broken link and dumps the chunk (scratch script `heapfx.py`).
Cores whose node had since been rebuilt were read with pbx-7's 22.11.0 binary and modules
(`res_pjsip_refer.so` / `chan_pjsip.so` are byte-identical across our 22.11.0 builds).

| Core (UTC) | Node / build | Corrupted chunk | Thread blocked on that chunk's mutex |
|---|---|---|---|
| 11-30 13:46 | pbx-6 22.11.0 | 0xc61 freed PJSIP `ast_channel`, fd `0x7f01_00000002` (SIGSEGV in `unlink_chunk`) | (none left) |
| 11-30 14:36 | pbx-6 22.11.0 | 0xc61 PJSIP channel, fd low half `2` | `ari_notify` → `ast_ari_transfer_message_create`, exten 112 |
| 11-30 14:43 | pbx-6 22.11.0 | same | `ari_notify` → `ast_bridge_transfer_acquire_bridge`, exten 158 |
| 11-30 15:32 | pbx-2 22.11.0 | same | `ari_notify` → `ast_refer_notify_transfer_request` |
| 11-30 18:45 | pbx-2 22.11.0 | same | `ari_notify` → `ast_refer_notify_transfer_request` |
| 11-30 19:05 | pbx-2 22.11.0 | same (`unlink_chunk`) | `ari_notify` → `ast_ari_transfer_message_create`, exten 215 |
| 11-30 19:32 | pbx-1 22.11.0 | same | `ari_notify` → `ast_bridge_transfer_acquire_bridge`, exten 209 |
| 11-30 21:37 | pbx-7 22.11.0 | same | `ari_notify` → `ast_bridge_transfer_acquire_bridge`, exten 252 |
| 11-30 23:14 | pbx-4 22.11.0 | same | `ari_notify` → `ast_ari_transfer_message_create`, exten 115 |
| 12-01 00:21 | pbx-2 22 branch 25b77cd | same | `ari_notify` → `ast_ari_transfer_message_create`, exten 148 |

The freed chunk is always 0xc61 bytes with `ast_channel_destructor` and `chan_pjsip_tech` still in
it; the `fd` pointer's upper half is intact and its lower 32 bits are `0x00000002` (a contended
`pthread_mutex_t.__lock`). The blocked thread's `futex_word` is that chunk's user address.

## Why the earlier theories looked plausible

- **Recording correlation** (the 5 nodes with the most recording-hours crashed most): the account
  hash puts the same busy accounts on the same nodes; accounts that transfer a lot also record a
  lot. pbx-4 (few recordings) crashing on 11-30 broke the pattern.
- **MALLOC_DEBUG nodes never crashed**: with MALLOC_DEBUG every block carries a header and freed
  blocks are wiped with 0xdeaddead and held in a 1,500-entry ring, so the stray lock lands on
  debug bytes instead of glibc's list pointers. (A hit inside the ring would be logged in
  `/var/log/asterisk/mmlog`; none was in ~25 node-hours, so the race simply didn't happen there.)
- **11-15 `proxy_media` bridges**: just timing; the transfer path is unrelated to native bridging.
- **The 22 branch (98498fb, 19b06ff)** doesn't touch `ari_notify()`, so pbx-2 crashed the same way.

## Fixes

1. **ARI app** (`conversation.ts`, attended transfer): `transfer_progress` only QUEUES the notify
   (`ast_indicate_data` -> REFER framehook -> `ast_sip_push_task` on the REFER serializer), so
   `ari_notify()` runs after our POST returns, after however long that serializer/taskpool takes.
   A fixed delay can't guarantee the order. `ari_notify()` ends by publishing `ChannelTransfer`
   (`state: channel_answered`) on the transferring channel, after its last use of the consult
   leg (the event keeps channel snapshots only). The app now waits for that event (at most
   `TRANSFER_NOTIFY_WAIT_SEC` = 3 s, then logs a warning) before it hangs up the transferring leg
   and lets the consult conversation hang up the phone's consult leg. User-facing timing is
   unchanged: the caller and the target are bridged before `transfer_progress`, and the phone gets
   its NOTIFY as soon as Asterisk sends it.
   Also fixed on the way: `Conversation.run()` handled every `ChannelTransfer` as a REFER,
   including our own progress notifies (`state: channel_declined`), so a declined REFER whose
   consult call was on another node was retried a second time. Only `state: invalid` (the REFER
   itself) is handled now.
2. **Asterisk patch** `telephony/asterisk/patches/0001-res_pjsip_refer-ari_notify-channel-reference.patch`:
   take a channel reference on the Replaces dialog's channel when the REFER arrives (dialog
   locked, consult call up) and pass that to `ast_refer_notify_transfer_request()`. Applied by the
   asterisk role (`asterisk_patches`, group_vars) to every node; the build is labelled
   `22.11.0-p<hash>`. Compiles cleanly against 22.11.0; applies to the 22 branch and master.
3. Debug builds removed (MALLOC_DEBUG, maxcalls 560, the 22-branch build on pbx-4).

Either fix alone closes our race; the patch also covers the phone hanging the consult leg up
itself at the wrong moment.

## Still to do

- Report upstream (asterisk/asterisk issue + the patch), with one of the cores' thread backtrace.
- Keep `/var/crash` cores until the patched build has run a few peaks without an abort.
