# concord-mcp vs coordinate

Date: 2026-11-30 (ran `date`). concord-mcp read at commit `e1ad838` (v0.26.0 plus 5 commits). coordinate read at `bb6129a`. Evidence tags: (M) measured or verified by running something today, (R) read in source or docs, (C) assessment or inference. No concord-mcp code was installed or executed, so nothing here about its runtime behaviour or footprint is measured. Concord is not in `candidates-survey.md` or the two orchestrator landscape docs (M, grep), so this adds to them.

## Verdict

concord-mcp is not a competitor to coordinate's queue, and not something to adopt as a dependency. It is a shared blackboard and message relay for agent sessions that something else started: no queue, no caps, no process supervision (R, C). It overlaps with exactly one part of coordinate, the entity mailbox (`send`, `inbox`, `agent`), and there it is far ahead. Treat it as a design source worth copying from. Coexisting with it is possible but needs the precautions in "If someone wants to run it anyway".

## 1. What concord-mcp is

A local MCP server (stdio) plus a `concord` CLI, tagline "Live messaging for coding agents". Agents register presence, claim tasks with a declared file and module scope, get overlap warnings, exchange direct messages across harnesses, and hand off work with evidence. Its README says it is "Not an orchestrator, code reviewer, hosted sync service, memory vector DB, or autonomous coding agent" ([README](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/README.md#what-this-is--is-not)) (R).

| Aspect | Finding | Source |
| --- | --- | --- |
| Surface | Five MCP tools: `start_work`, `inspect_work`, `update_work`, `transfer_work`, `finish_work`; `concord work` runs the same handlers from a shell | [README, tools](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/README.md#the-tools) (R) |
| Runtime | TypeScript on Node >= 22.12; better-sqlite3, MCP SDK, zod, ink and react for the TUI | [package.json](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/package.json) (R) |
| Layers | `tools`/`cli` over `domain`/`artifacts` over `db` over `config`; plus `install/` (per-harness config writers), `relay/` (live delivery), `cloud/`, `telemetry/` | [CLAUDE.md](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/CLAUDE.md) (R) |
| Store | SQLite WAL in `.concord/` at the repo root, shared by linked worktrees; `~/.concord/global.db` in global mode; ordered migrations on `user_version` | [schema.ts](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/src/db/schema.ts), [connection.ts](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/src/db/connection.ts) (R) |
| Processes | No daemon. One MCP server per session, plus hooks, a monitor script or adapter host depending on the harness | [plugin/](https://github.com/Get-Concord-AI/concord-mcp/tree/e1ad838/plugin) (R) |
| Cross-machine | Concord Cloud (`api.getconcord.ai`), a hosted service; the org's only public repos are the client and `.github`, so the server is presumably closed | [cloud.ts](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/src/cli/commands/cloud.ts) (R, C) |
| License | MIT | [LICENSE](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/LICENSE) (R) |

### Mechanisms

Claims and ownership (R): a claim is a task row with expected files, modules, domains and risk tags. Overlap detection compares files, directory containment and normalized word tokens ([overlap.ts](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/src/domain/overlap.ts)). It is advisory: [claim-work.ts](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/src/tools/claim-work.ts) rejects only a claim on a task id someone else owns, never a file overlap. Lifecycle changes require `expected_version` (compare and swap), run in immediate transactions, and land in an append-only ownership history. Assignment and handoff need acceptance and can carry a lease deadline. Presence is derived from `last_seen`: live under 5 min, idle under 30 min, away under 1 h, then archived ([presence.ts](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/src/domain/presence.ts)).

Messaging (R): the strongest part ([messaging-v2.md](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/docs/messaging-v2.md), [agent-messages.ts](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/src/db/repositories/agent-messages.ts)). States are `sent`, `delivered`, `read`, `replied`, `failed`. Each transition is a guarded `UPDATE ... WHERE status = <previous>`; claiming runs `BEGIN IMMEDIATE` so a hook and a monitor draining together cannot both take a row. A send to an offline registered agent queues with a 24 h TTL, expired lazily (no daemon). A delivered but unread message is requeued when its session ends or vanishes. `read` is recorded only on evidence that the message id reached the model's input (prompt payload, transcript entry followed by an assistant entry, or a Codex turn event), with no timing fallback. Idempotency keys are unique per sender. Inbox reads are scoped to the resolved caller, documented honestly as a cooperative boundary and not a security one.

Delivery into running sessions (R): per harness. Claude Code uses a plugin with `PostToolUse` and `Stop` drains, a monitor script, and an `asyncRewake` Stop hook for SDK-hosted sessions ([hooks.json](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/plugin/concord-relay/hooks/hooks.json)). Codex uses a managed host that attaches to the app-server and can start or steer turns. Several harnesses only receive on their next turn.

Maturity (M for counts, through the GitHub and npm APIs today): created 2026-07-14; 723 commits, 120 of them in the last 31 days; 40 GitHub contributors with one author at 460 commits; 38 tags; 260 merged PRs; 37 open issues and 25 open PRs; 1,706 stars, 100 forks, 4 watchers; 4,097 npm downloads from 10-31 to 11-29. About 29k lines in `src/` and 30k lines of tests in 141 test files. CI runs lint, typecheck and tests on Ubuntu and Windows with Node 22 and 24, plus cross-harness and fake-model real-harness e2e jobs; the latest main run passed and the four before it were cancelled. I did not run the tests. The star timeline was not available from the API, so I cannot say whether the star-to-watcher ratio means anything; do not use stars as a signal (C). Download counts include CI and upgrade traffic and are not a user count (C).

## 2. Comparison

coordinate in one line: a per-device SQLite queue that admits, runs, parks and retries agent sessions and shell jobs under caps (`ARCHITECTURE.md`). coordinate `src/` is about 6.8k lines (M).

| Concern | coordinate | concord-mcp | Stronger |
| --- | --- | --- | --- |
| Question answered | May this run now, and does it survive a crash? | Who is doing what, and can I tell them? | Different layers |
| Starts and supervises processes | Yes: daemon, shell jobs, ACP lane, process groups | No. Adapters start or steer turns in existing sessions; agent spawning is an open request ([#359](https://github.com/Get-Concord-AI/concord-mcp/issues/359)) | coordinate |
| Queue, priority, retries, deadlines | Yes (`ARCHITECTURE.md` "Job lifecycle") | None for work; only a message queue | coordinate |
| Admission caps | Machine, repo, tool slots, weighted FIFO leases, seats | None found (grep) | coordinate |
| Durability | SQLite WAL, job leases, reap and requeue, `session/load` resume | SQLite WAL, versioned rows, at-least-once messages; claims persist but nothing re-runs work | coordinate for execution, concord for message delivery |
| Parking | Parked job holds no process | No such concept; waiting for mail can keep a poller or hook process alive | coordinate |
| Conflict avoidance | Repo cap serializes work per repo | Declared file and module claims with overlap warnings, finer grained, advisory | concord for visibility, coordinate for enforcement |
| Agent messaging | `send`/`inbox`, dedupe key, alarms, dead letters, wake of parked jobs; no delivery into running sessions | Receipts, requeue, TTL, privacy scoping, per-harness live delivery | concord, clearly |
| Handoff and review evidence | Events, logs, `why` | `HANDOFF.md`, `REVIEW_PACKET.md`, structured evidence | concord |
| Harness coverage | ACP agents it dispatches; guard and seat wrappers | Config writers and adapters; README lists 16 named clients and hosts; much of it unverified under embedding hosts | concord for breadth |
| MCP surface | None; CLI plus skill. ACP sessions are opened with `mcpServers: []` (`src/acp.ts`) | MCP first, CLI mirror | concord |
| Multi-device | Designed, not built | Hosted cloud | concord ships it, at the price of a third-party service |
| Footprint | Native binary, daemon idle 5.9 MB (M, historic VPS run, `ARCHITECTURE.md`) | Node per session plus pollers; unmeasured | coordinate (C) |
| Telemetry | None built; opt-out design with notice first | On by default, to the vendor | coordinate |

Against `delegate-task-enforcement.md`: concord does nothing for the problem measured there (12 resident sessions and 1.33 GB while the queue reported 0). It admits nothing and counts nothing, and it adds processes to every session it touches.

## 3. Adversarial pass

### Looks good in the README, likely is not

1. "Detect overlapping work before agents edit." It depends on the agent calling `start_work` and declaring its files honestly, and the result is a warning. The one blocking path, the `pre-tool-use` guard, is opt-in (`setup --claude-hooks`), blocks only when `CONCORD_TASK` is set, and at `e1ad838` compares Claude Code's absolute `file_path` against relative claims by string prefix, resolving checkout-relative paths only when someone holds a repo-root claim. So it should not block ordinary Claude Code edits in local mode (R: [overlap-paths.ts](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/src/workspaces/overlap-paths.ts), [overlap-check.ts](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/src/cli/commands/overlap-check.ts); open bug [#370](https://github.com/Get-Concord-AI/concord-mcp/issues/370) with a repro). This is the same lesson as `enforcement.md` layer 0: instructions plus a leaky hook is advisory.
2. "Talk to each other" across a long harness list. Live push varies a lot. Their own [T3 Code guide](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/docs/t3-code.md) verifies only MCP registration, cross-worktree workspace resolution, Claude mid-turn delivery and a next-prompt Codex drain. Idle Claude wake under T3 was tried and not observed.
3. Safe next to T3 Code. It is not, for Codex: `codexThreadHostable` excludes only Conductor ([embedding-host.ts](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/src/cli/embedding-host.ts)), so Concord's managed host attaches to T3-owned Codex threads and can start turns T3 never shows, writing the same rollout. Their guide calls it a competing writer and tells users to hand-edit `config.toml`; re-running setup puts it back (R). For coordinate this is also load that holds no seat.
4. Concurrency robustness. Open bug [#369](https://github.com/Get-Concord-AI/concord-mcp/issues/369) reports that 20 simultaneous `start_work` calls mostly failed with `database is locked` and that a fresh store could be left unusable (reported on 0.22.0, not reproduced here). The handlers now use immediate transactions, which should address the lock part; the migration runner still reads `user_version` outside a deferred transaction, so the migration race looks present by code reading (R, C). [#429](https://github.com/Get-Concord-AI/concord-mcp/issues/429) (open) reports `start_work` succeeding while leaving a task unowned.
5. "Local-first." True for the store. Telemetry is on by default to `getconcord.ai`; their README says the server keeps the request IP and a country code with no automatic expiry. The notice is one stderr line printed by the same invocation that then starts sending; under MCP, stderr lands in client logs, so many users will not see it ([client.ts](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/src/telemetry/client.ts)) (R, C). Opt out with `CONCORD_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1`. A daily npm registry update check also runs.
6. "One small MCP server." `setup` edits MCP, hook and instruction files for every detected harness, and global mode (default yes when asked) edits user-level `CLAUDE.md`, `AGENTS.md` and others. The surface to audit and undo is large; [#265](https://github.com/Get-Concord-AI/concord-mcp/issues/265) reports drifting markers in Codex config. The source is about four times the size of coordinate's, about a fifth of it in `src/install/` (M).
7. Cost per session. In local mode the Claude monitor loop runs `concord inbox drain` every 2 s, a new Node process each time ([watch-inbox.sh](https://github.com/Get-Concord-AI/concord-mcp/blob/e1ad838/plugin/concord-relay/scripts/watch-inbox.sh)); twelve interactive sessions would mean about six Node starts per second (C, arithmetic, unmeasured). SDK-hosted sessions arm a waiter hook with an 86,400 s timeout after each Stop.

### Looks modest, is actually good

1. The receipt state machine and its failure rules (requeue on session death, no timing-based "read", subagent hooks ignored) are the result of real bugs found in real harnesses, written down with acceptance tests.
2. Caller identity is resolved from the session and overrides a model-supplied `agent_id` for writes, including the `/resume` case through per-ancestor-pid bindings.
3. The T3 guide separates verified from inferred rows and says what was not observed. That is better evidence hygiene than most surveyed projects.
4. "Do not add more tools without explicit product pull" and one handler set behind MCP and CLI.
5. Engineering rules enforced in CI (strict types, no casts, 1000 line file cap, one-way layering).

## 4. Takeaways for coordinate

### Probe results

Comparing the mailboxes exposed gaps on our side. Run from source (`node bin/coordinate.mjs`, Node 26.13.1, not the compiled binary) against throwaway databases with `COORDINATE_DB`, `COORDINATE_CONFIG` and XDG overrides; the live queue was not touched; no daemon ran. Host: Apple M4, 10 cores, macOS 27.2.1, load average 6.28 3.69 3.60.

| Probe | Steps | Result (M) |
| --- | --- | --- |
| A, send before park | `enqueue`, `send job:1 hello`, `wait-on 1 ev`, one maintenance pass (any `lease acquire`) | Job stays `waiting` with the message `pending`; `why 1` says only `coordinate release ev` |
| B, release before wait | `enqueue`, `release ev2`, `wait-on 2 ev2` | Job parks; the release is gone |
| C, unknown recipient | `send agent:backend hi`, one maintenance pass | Send exits 0 with an id, then the message is dead-lettered (`message_dead`) |
| D, third-party read | `send agent:alice secret --from agent:bob`, any caller runs `inbox agent:alice` twice | Any caller reads and consumes it; the second read is empty; `--from` is self-asserted |
| E, fresh-store race | 20 concurrent `enqueue` on a new database, 3 trials | 60 of 60 succeeded (concord's #369 scenario, applied to us; same shape of load, not the same operation) |

Probe A reproduces with a queued job; `waitOn` treats queued and running the same, so a running job should behave identically (R, C).

### Actions, in priority order

1. Close the lost wakeup. `waitOn` (`src/queue.ts`) should check for due pending mail for `job:<id>` in the same write transaction and requeue instead of parking. Decide whether `release(event)` with no waiter is buffered or documented as edge triggered. Also wrap `sendMessage`'s insert and wake in one transaction; today a crash between them leaves a parked job unwoken (R, C). Related: `research/actor-model.md` section 6 "Options" recommended Option B scoped to "the mailbox table, the consume-on-park path and alarms-as-messages first" and named lost wakeup as the gap; consume-on-park did not land, and the `src/queue.ts` mailbox comment overstates the fix. `test/mailbox.test.mjs` covers only park then send; add send then park.
2. Check future alarms too: only `sendMessage` wakes a job, immediately, even when `--at` is in the future, and I found no tick that wakes a parked job when `deliver_at` arrives (R, not probed). `surfaces-design.md` section 4 "Mailbox".
3. Stop losing and growing mail. Refuse an unknown `agent:` recipient at send time, and hold mail for a known but lapsed one for a TTL instead of dead-lettering at the next maintenance pass (concord: 24 h). `reapMailbox` deletes only `delivered` rows, so `dead` rows are never collected, against the bounded-storage requirement in `ARCHITECTURE.md` "Requirements in one screen" (R). Entity TTL rules are in `surfaces-design.md` section 1.
4. Adopt receipts when delivery adapters are built: `sent`, `delivered`, `read` (or `acked`), `replied`, `failed`; guarded transitions; requeue when the consuming session or attempt dies; dedupe key scoped per sender (ours is global); inbox defaulting to the caller's own identity (`COORDINATE_JOB_ID` or a registered name). Today `inbox` marks delivered on read, which is at-most-once and weaker than the job lane's at-least-once (`ARCHITECTURE.md` "Durability model"). Applies to `pluggable-tool-a2a-surfaces-2026-11-25.md` Part 2, "Mailbox core".
5. Correct the a2a landscape. `pluggable-tool-a2a-surfaces-2026-11-25.md` says Agent Relay is "the only shipping implementation of hook-based delivery into running Claude Code/Codex sessions". concord-mcp (created 2026-07-14) is another: MIT and local SQLite first, which answers the durability objection to Agent Relay in that section, but not the identity one (its ids come from sessions, not durable jobs) or the fast-moving external dependency one. For build-order step 3 ("hook-based delivery adapter for outside sessions"), use Concord's hook formats and evidence rules as the reference. Copy the formats, not the 2 s process-spawning poll.
6. Do not build a many-harness installer. Concord's `src/install/` alone is about 5.6k lines (M), close to our whole source, and three of the four fixes in its 0.26.0 changelog are installer or config fixes. Keep adapters at the process boundary (`surfaces-design.md` "The extension contract"). A relay adapter could call `concord work update` with a `prompt` operation through `--json`, like any other sink (C, not tried).
7. Cheap interop now: a job can set `CONCORD_AGENT_ID=coordinate:job:<id>` so retries keep one identity. It could become part of a generic per-job env option; do not add a Concord-specific variable to `ARCHITECTURE.md` "Agent contract". Verify first that the harness passes env through to its MCP server (Concord says Codex does not) (R, C).
8. Teach the audit about relay-started turns. `seats-audit-design.md` section 5 matches agent binaries by name; a Concord `host-codex` is not on that list and its turns run in a Codex app-server T3 does not own. If Concord is ever installed here, expect unseated Codex activity, and spike what `coordinate audit` reports (C).
9. If an MCP surface is ever added (`pluggable-tool-a2a-surfaces` lists MCP middleware as a later adapter): few tools, the same handlers as the CLI, caller identity resolved server side, and watch schema token cost (their open [#219](https://github.com/Get-Concord-AI/concord-mcp/issues/219)).
10. Telemetry, before it ships (`ARCHITECTURE.md` "Telemetry", `research/telemetry.md`): our "nothing before the notice has been shown" should mean shown on a TTY in an earlier invocation. Never count a daemon or hook stderr write as shown, and do not retain IP addresses.
11. Docs drift found on the way (M): the `usage` string in `src/main.ts` omits `lease`, `run`, `send`, `inbox`, `agent` and `audit`; `skills/coordinate/SKILL.md` and `docs/cli.md` have no `send`, `inbox` or `agent register`; `ARCHITECTURE.md` still presents the mailbox as P2. Agents cannot use a mailbox they are never told about, which is the one thing Concord's installer does well.

Not recommended: file-level claims inside coordinate. Advisory scope declarations are Concord's product, they need agent cooperation, and a repo cap plus worktrees already covers the failure that hurts here (C).

## If someone wants to run it anyway

Trial it in one throwaway repo with `CONCORD_TELEMETRY_DISABLED=1` set in every environment that spawns it (including the MCP and hook environments), decline global mode (`--no-global`), use `--no-adapters` unless testing delivery, and under T3 remove the Codex `SessionStart` host entry as their guide describes. Measure per-session RSS and process churn before leaving it on. None of this was tried.

## Open questions

- Footprint of one session with the MCP server, monitor and rewake waiter (unmeasured).
- Whether #370 and the migration half of #369 reproduce on v0.26.0 (code reading says yes, not run).
- Concord Cloud's data handling for message content (not reviewed).
- Whether probes A to D behave the same on the compiled binary.
