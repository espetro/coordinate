# Mailbox v2: what to copy from concord-mcp, mapped to our code

Date: 2026-11-30. Input: `.agents/docs/research/concord-mcp-vs-coordinate.md` (delegate research, commit e1ad838 of concord) plus a read of `src/queue.ts`, `src/main.ts`, `test/mailbox.test.mjs` and `surfaces-design.md` at bb9e4a8. Scope: the entity mailbox only. Claims/overlap coordination and hook-based live delivery are other layers, covered below under "not now".

Status 2026-11-30: items 1, 2, 3 and 5 are built, and item 4 as `acked_at` plus `inbox --ack`. Item 6 is not built. The gaps below describe the code before that work. Item 2 differs slightly from the text: the TTL counts from the later of insert and delivery time. Item 5 sends the line to any starting job with due mail, not only to woken ones.

## Where the mailbox stands

Shipped in PR #28: `mailbox(owner_id, kind, payload, sender, dedupe_key, deliver_at, state, created_at, delivered_at)` with states pending/delivered/dead, CLI `send`/`inbox`, wake-on-send for `job:` owners, alarms via future `deliver_at`, dead-letter reaping and a 7-day delivered GC. Ten tests in `test/mailbox.test.mjs`.

Verified gaps, reproduced by the concord delegate on temp DBs and confirmed by reading the code:

- **B1, send-before-park is lost.** `waitOn` (queue.ts:869) flips a job to `waiting` without consulting the mailbox; `sendMessage` (queue.ts:1362) only wakes a job already `waiting`. Mail sent in the window between enqueue and park, or to a job that parks later, sits pending while the job sleeps. The schema comment at queue.ts:195 promises "a signal sent before the recipient parks is kept instead of lost" — kept, yes; delivered, no.
- **B2, mail to a never-registered owner dies on the next reap.** `ownerIsAlive` (queue.ts:1067) returns false for an `agent:` id with no entity row, so `reapMailbox` dead-letters pending mail immediately. Concord queues to offline *registered* agents with a 24 h TTL; we have no grace window at all.
- **B3, any caller reads any inbox.** `coordinate inbox <owner>` (main.ts:983) takes an arbitrary owner with no identity check. Concord scopes inbox reads to the resolved caller and documents the boundary honestly as cooperative, not secure. Ours is wide open.
- **B4, wake carries no data.** Waking requeues the job (queue.ts:1364) but nothing tells the agent mail is waiting; it must know to poll `inbox`. The P2 goal "the wake carries data" is half-built: the event fires, the payload does not travel.

## What concord does better, concretely

From the research doc's mechanism section (all (R) there): state machine sent→delivered→read→replied|failed with guarded `UPDATE ... WHERE status=<prev>` transitions; `read` recorded only on evidence the message reached the model (prompt payload, transcript entry, turn event); delivered-but-unread requeued when the session ends; offline-registered queue with 24 h lazy TTL; idempotency keys unique per sender; inbox scoped to resolved caller; presence derived from `last_seen`.

## Copy list, ranked

**P0 — correctness fixes (small, each with a regression test).**

1. **Park consults the mailbox.** In `waitOn`, inside the same `writeTx`, after the status flip check for due pending mail on `job:<jid>`; if present, emit `woken` immediately instead of leaving the job asleep. `sendMessage` already covers the other ordering. Together they close B1 in both directions. Alternative shape: keep parking but have the daemon's next tick release jobs with due mail — the in-transaction check is cheaper and needs no daemon.
2. **Pending-mail TTL before dead-letter.** Add `expires_at REAL` to `mailbox` (additive `ALTER TABLE`, same pattern as `migrateJobs` column adds at queue.ts:441). `reapMailbox` dead-letters only when the owner is dead AND the message is past `expires_at` (set to now+24h at insert, matching concord's offline TTL). Never-registered owners get the same grace; truly bogus mail still dies, one day later. Bounded storage is preserved: pending rows now have a TTL too, not just delivered.
3. **Inbox caller scoping, honestly.** Bare `coordinate inbox` defaults to `--self` (job env or parent pid). Foreign-owner reads stay allowed — the boundary is cooperative, same as concord's — but emit an `inbox_read_foreign` event so drift is visible in `events --follow` and the audit loop. No auth pretense.

**P1 — receipts.**

4. **`acked_at` column + `coordinate mail ack`.** Our `delivered` means "an inbox call consumed it", which is weaker than concord's `read` (evidence it reached the model). Cheap middle step: additive `acked_at REAL`; `inbox --mark` keeps setting `delivered_at`, a new `mail ack <id>` (or `inbox --ack`) sets `acked_at` when the agent confirms processing. Full concord-style evidence tracking (transcript inspection) is not worth it for queue-managed jobs — the agent contract can simply require acking. If a real `read` state is wanted later, the CHECK constraint needs a mailbox table rebuild like `migrateJobs` does for `jobs`; the additive column avoids that now.

**P2 — wake carries data, literally.**

5. **Resume-prompt injection.** When the daemon claims a job that was parked (or requeues a woken one), prepend a digest to the ACP resume prompt: "coordinate: N message(s) waiting, run `coordinate inbox --self`". For the ACP lane this is a prompt-string change in `src/acp.ts`/`src/daemon.ts`; cmd jobs get the same line on stderr at claim. This is the single highest-leverage item: it converts the mailbox from pull-only to push, using machinery we already own, with none of concord's per-harness hook sprawl.

**P3 — presence for free.**

6. **Heartbeat touch on send/inbox.** `sendMessage` and `inboxMessages` already know sender and owner; touching `entities.heartbeat_ts` for `agent:`/`pid:` owners gives concord-style last_seen liveness on top of the seats/audit work, for the cost of two UPDATEs. Only if an agent registry (`coordinate agent register`, already in the CLI per the mailbox tests) becomes a real thing — otherwise skip.

## Not now

- **Hook-based live delivery into running sessions.** Concord's per-harness adapters (Claude plugin drains, Codex app-server attach, asyncRewake) are the reference design for the a2a-surfaces build-order step 3, which already says to evaluate their hook formats. For queue-managed jobs, item 5 covers the need natively. Do not build both; the hook adapter is for sessions outside the queue.
- **Claims/overlap coordination.** File-scope claims with CAS versions are a different layer (work partitioning, not messaging). Interesting for a future `claims` surface; not mailbox work.
- **Per-sender dedupe scoping.** Ours is globally unique on `dedupe_key`; concord scopes per sender. Global is stricter and simpler; revisit only if cross-agent key collisions actually occur.
- **Cloud/relay, hosted presence.** Out of scope by design (local-first, per-device DBs).
- **Their 2 s process-spawning poll.** The concord doc already flags it; event-driven beats it everywhere we operate.

## Also fix while here

`pluggable-tool-a2a-surfaces-2026-11-25.md` line ~101 calls Agent Relay "the only shipping implementation of hook-based delivery into running Claude Code/Codex sessions". concord-mcp (MIT, created 2026-07-14) is another, local-SQLite-first, which answers that doc's own durability objection. Corrected in place.

## Suggested order

B1+B2+B3 as one commit series with regression tests in `test/mailbox.test.mjs` (the delegate's repro cases are ready-made test specs), then `acked_at`, then resume-prompt injection as its own change since it touches the ACP lane. Each step is independently shippable; none blocks the seats/audit enforcement work already landed.
