# Design: seats, audit and observability for agent sessions

Date: 2026-11-29 (ran `date`). Host: kinosmac, macOS, coordinate main branch. Extends [enforcement.md](enforcement.md), [delegate-task-enforcement.md](../research/delegate-task-enforcement.md), [t3-admission-plan.md](t3-admission-plan.md) and [surfaces-design.md](surfaces-design.md).

Evidence tags: M = measured or read on this host, R = read in a primary source, C = claim or inference. Markdown: one paragraph per line, no hard wrap.

## 1. Goal and invariant

The device invariant is: every resident agent session is either admitted through a coordinate lease ("seated"), parked by coordinate, or reported by `coordinate audit` as unseated.

Two user-visible modes, set in coordinate config:

- `observability: queue-only` (default). Coordinate records and reports only what it admitted: its own jobs, leases, waits, events. No wrapper, no audit, no provider integration. Existing behaviour plus existing lease tooling.
- `observability: full`. Everything below turns on: the T3 provider wrappers seat every T3 session, the daemon runs the audit tick, drift events are emitted, and the capacity hook can be installed.

Enforcement never depends on the agent reading or following a rule. The rule text becomes one sentence (section 7), and it describes the mechanism rather than pleading.

## 2. How other harnesses do this (2026-11 survey)

Full detail: [delegate-task-enforcement.md section 7](../research/delegate-task-enforcement.md), [orchestrators-landscape-a.md](../research/orchestrators-landscape-a.md), [observability.md](../research/observability.md). Findings added this round:

- **T3 Code** (R, landscape-b): event-sourced commands, events, projections, outbox in one SQLite transaction, log kept about a day, settled effects 7 days. RestartContinuation poison-message guard at 3 per 5 minutes. Open issue: ACP background tasks stuck RUNNING after kill or timer expiry (#25599). T3 does not reap idle sessions; its stuck-RUNNING gap is the same class of problem coordinate's park/wake path solves.
- **Orca** (R): heartbeats every 1-60 min, `worker_done` exactly once keyed by task and dispatch id, decision gates, provider usage limits and reset times in the panel. Mutation receipts capped at 10k rows and 30 days. Open issue #40261: the daemon never reaps detached PTYs, so idle sessions exhaust RAM, which is the slow failure only a resource signal catches.
- **Paperclip** (R): `maxConcurrentRuns` 20 per agent in its DB, wakeups coalesced and queued, startup reaps orphans and resumes the queue. Open issue #13631, "agent stuck running, wakeup stuck claimed, result and usage lost": keeping usage only in the process loses it exactly when the audit would need it.
- **Grokbot / Grok Bot** (R, xAI product and community write-ups): long-lived coordinator bot delegates to a worker fleet, with a per-agent scheduler over user, agent and background lanes. The notable pattern is **shims**: deterministic guardrail patches are versioned artifacts with their own lifecycle, every firing is logged centrally, and a bot watches the firing counts; when a shim stops firing, a bot opens a PR proposing its removal. Guardrails as observable, disposable code, not prose. This is the template for our hooks and wrappers: each one logs its own firings, and drift in firing counts is a review signal, not a silent permanent fixture.
- **Mausbot / OpenMausBot** (R, docs and README): one local harness server on loopback owns every agent process and normalizes claude, codex, grok and the ACP family into one canonical runtime event stream, logged per-thread as NDJSON. Permission broker turns every risky action into an approval card. Observability is the architecture: there is no second way to start an agent process, so there is no drift to detect. Also relevant: engines "degrade to unavailable, never crash the fleet", and the MCP surface is "deliberately bounded".
- **Hermes Agent** (R, docs and source): ACP adapter tracks sessions in a thread-safe manager, terminal outcomes come from "the gateway's structured execution result, not from assistant prose", and delegation lifecycle (`subagent.spawn_requested`, `start`, `complete`) is relayed to the parent with ownership ContextVars so concurrent and nested batches cannot cross-attribute (PR #142400). Lesson for `coordinate audit`: attribute every session to its owner deterministically, from structured state, never by parsing output.
- **Rivet / agentOS** (R): limit contract, worth copying verbatim: every bound is bounded by default, emits a structured warning at 80% of capacity, "once per crossing and re-armed only after recovery", and fails with an error that names the limit and the config path to raise it.
- **Cloudroom** (R): disk guard with hysteresis (warn at 5GB, freeze agents under 2GB) and an open issue asking for admission control with "no admission control" for fan-outs (#65). Cautionary tale: resource guard without admission is half a design.

Takeaway: every surveyed harness enforces only at spawns it owns and observes through one canonical event stream. None surveys sessions a different harness started. Admission at the process an agent cannot route around (the provider launch command) plus a process-table audit is the pattern nobody ships on a single laptop, and the one coordinate can.

## 3. What exists today (M)

Read on this host on 2026-11-29, coordinate main:

- `coordinate run` exists ([src/main.ts:789](../../src/main.ts)) and is already the right shape: classify the command with the toolclass table, acquire a lease on the slot key, spawn with `stdio: inherit`, babysit by refreshing the grant, release on exit, passthrough when unclassified. It currently defaults to an unbounded wait (`deadlineAt = null`) when the slot is full, which is the behaviour the T3 wrapper needs to change per-seat.
- The lease layer already has acquire, release, cancel, refresh, list, waits ([src/main.ts](../../src/main.ts), `lease` verb), TTL refresh and a wake path that only wakes legacy parked jobs when the acquire can proceed ([src/queue.ts:1140](../../src/queue.ts)).
- Park/wake is real and cheap: 326 bytes per parked session, wake p50 112ms at 1,000 parked ([park-wake.md](park-wake.md), M). This is what makes full seat cost acceptable: the seat is held by active work, and coordinate is designed to park and release rather than to pin.

The user's correction to the earlier draft stands: idle and awaiting sessions are exactly what coordinate parks to free capacity, event-loop style. A seat should therefore represent active work, and the audit's "unseated resident session" classification must distinguish an actively burning session from an idle one it cannot park because it belongs to another harness (section 5).

## 4. Seat at the spawner: T3 provider wrappers

T3 starts every agent session by running the provider's launch command from `~/.t3/userdata/settings.json`. Codex and maki already point at wrapper scripts (`codex-t3`, `maki-t3`). New wrappers change one line, adding the seat lease around the existing exec:

```sh
#!/bin/zsh
export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"
exec coordinate run --key machine --cost "${COORD_SEAT_COST:-1}" --wait-timeout 0 \
  --label "t3:${T3CODE_THREAD_ID:-unknown}" -- "$@" 2>"$HOME/.local/state/coordinate/wrapper-$$.log"
```

Notes:

- `--wait-timeout 0` is fail-fast: when the machine slot is full, the provider exits non-zero immediately and T3 surfaces a start error. Blocking silently inside T3's spawn path would strand thread startup. (Flag name illustrative; today's `run` takes `--wait <dur>`, so the wrapper passes a zero duration or we add the flag.)
- Cost per harness from measured RSS (M, delegate-task-enforcement.md section 1): `claude` 2, `devin` 1, `maki` 1. Re-derive from the presence-aware RSS curve before widening. **Superseded 2026-12-01 (budget-lanes):** every seat costs exactly 1. The seat is the unit of budget and "cap N = N sessions" must stay a true sentence; per-harness RSS weighting moved to the idea graveyard, and cheap deterministic work instead gets fractional costs through `[lanes]` (costs are multiples of 0.25 so SUM(cost) never drifts). Admission changed with it: the wrapper no longer passes `--fail-fast`, so a full machine queues a session instead of denying it (exit 4 stayed available to explicit `coordinate run --fail-fast` callers).
- Idle seats are returned by coordinate, not by the wrapper: the wrapper holds the lease only while the session process lives, and coordinate's park/wake design (section 3) means a session that coordinate itself parks releases its units. For sessions coordinate cannot park (T3 owns them), the wrapper holds the seat for the process lifetime, and the audit's classification tells the user which seats are active versus idle-but-foreign (section 5).
- Coverage by provider: devin, codex, maki seatable now; `claudeAgent` shows no `binaryPath` key (M), so Claude sessions stay uncovered by the wrapper (C, spike whether T3 accepts a launch command for it). Audit covers the gap by reporting them.
- Spike before adoption, each with `timeout` and only PIDs we started: (a) does T3 surface a clean provider start error on non-zero exit; (b) does `coordinate run` forward stdio and signals transparently for an ACP stdio session; (c) does T3 restart a provider on resume, which would double-count briefly.

## 5. `coordinate audit`: ground truth and drift signal

New verb, report-only by default. Walks the process table and classifies each agent process:

| Classification | Meaning | Source |
| --- | --- | --- |
| `queued` | admitted through the queue | the process group belongs to a running job row |
| `seated` | holds a wrapper lease | an ancestor pid holds a coordinate lease |
| `parked` | coordinate parked it | the process group belongs to a waiting job row |
| `unseated-t3` | T3 session with no seat | an ancestor is a T3 runtime process, no lease covers it |
| `ad-hoc` | none of the above | no job, no seat, no T3 parent |

**Implementation note (measured 2026-11-29): the classifier is structural, not env-based.** The original design read `COORDINATE_JOB_ID` and `T3CODE_THREAD_ID` from each process's environment. On macOS that is not possible: `ps -E`, `ps eww` and `KERN_PROCARGS2` all omit or truncate the environment of a process you did not spawn (measured on this host: `ps -E -p <pid>` returns only the command line for a child, and `sysctl KERN_PROCARGS2` returns argc/argv without the env block for the same pid). Linux `/proc/<pid>/environ` does work. So the classifier uses what the OS does expose on macOS, the process group and the parent chain, plus the queue's own rows, and that is sufficient for every classification above. An env-only audit would have reported every macOS session as ad-hoc.

Drift is the delta between ticks: `unseated-t3` or `ad-hoc` rows emit a `session_drift` event into the existing events feed when the set changes. This catches every bypass in the research catalog, on every harness, including a removed wrapper (a T3 child with no lease owner) and a job row whose process group no longer matches its pid.

Two rules keep it honest and safe:

- The audit tick runs from the daemon's maintenance loop under `observability: full`, so detection does not depend on anyone asking. In `queue-only` the verb still exists but the tick does not run.
- Attribution comes from structured state (process group, ancestry, lease rows), never from output parsing, per the Hermes lesson (section 2).

Optional teeth, deferred: on a persistent `unseated-t3` or `ad-hoc` session, `taskpolicy -b -p <pid>` demotion, measured to work without root ([presence-aware-concurrency.md](../research/presence-aware-concurrency.md)). Reversible, follows the process-safety rule (verify the pid's cmdline before signalling). Never kill from the audit tick in v1.

Measured on kinosmac the same day: the audit listed 5 live `maki` sessions as `unseated-t3`, matching the 12-session drift the research doc recorded, and zero as queued or seated (the wrapper is not installed yet).

## 6. Hooks as the explanation layer

Hooks stay subordinate to the wrapper: capacity checks at decision time with a message the model can read, not a security boundary. Their telemetry is the Grokbot shim pattern (section 2): every firing is logged as an event, and firing counts are reviewed so a hook that never fires or fires wrongly gets removed, not fossilized.

- Claude Code: `PreToolUse` on `mcp__t3-code__delegate_task|mcp__t3-code__t3_thread_launch|create_threads|Agent`, reading `coordinate lease list` for the machine key, denying with "seats N/N, retry or coordinate enqueue" when full. `PostToolUse` on `Agent` with `status: "async_launched"` emits a session event. `ConfigChange` hook reports settings edits as drift events.
- Codex: same matcher, answering `deny` and never `ask` (fail-open trap, R). Managed placement via `allow_managed_hooks_only` when we ship it, per section 4 of the research doc.
- Installed under `observability: full` only. The installer writes a marker file listing what it installed, so `coordinate audit` can verify installation and report its absence as drift.

## 7. Rule text

One boundary, one place, referenced from the transport table in `~/rules/delegation.md`:

"Every agent session on this machine holds a coordinate seat or is parked by coordinate. T3 sessions get their seat automatically from the provider wrapper. Anything that will outlive your turn goes through `coordinate enqueue`."

Delete "short or interactive" everywhere it appears: that phrase is what the trigger agent leaned on. `enforcement.md` layer 1 gets corrected: the guard is warn-mode and not installed in any CLI's hooks (M), which the marker file from section 6 now reports.

## 8. Sequencing

Shipped on 2026-11-29 (step 1 partially, steps 2 and 3 done):

1. Wrapper spike on devin only, fail-fast cost 1. Accept: cap N means opening thread N+1 from any path fails with a clear seat error, and the seat frees within one lease TTL of the session dying. **Done as a mechanism** (`scripts/coordinate-seat`, `scripts/coordinate-seat-install`, `coordinate run --fail-fast --label`): the seat grants when the machine key has capacity and exits 4 with `{"error":"seat_unavailable"}` when it does not. Not yet installed into T3 provider commands on any device.
2. `coordinate audit` verb, report-only, run by hand, then the daemon tick under `observability: full`. Accept: classifies today's live sessions correctly, and a hand-started `claude -p` shows as `ad-hoc`. **Done**: the verb ships, the daemon tick ships behind the knob, and on kinosmac it correctly listed the 5 live `maki` sessions as `unseated-t3`.
3. Config knob `observability: queue-only | full`, default queue-only, and the wrapper installation script that writes the marker file. **Done**: `[observability] mode` in config.toml, `COORDINATE_OBSERVABILITY` env override, and `coordinate-seat-install` writing `~/.local/state/coordinate/seat-wrapper.json`.
4. Rule rewrite (section 7) and the `enforcement.md` correction. **Done**: `~/rules/delegation.md` (symlinked as `~/HARNESSES.md`) drops "short or interactive" and states the seat invariant; `enforcement.md` no longer claims the guard is installed and gains layer 1.5.
5. Capacity hooks (section 6) once seats exist, because they need something true to report.
6. `taskpolicy` teeth and memory-pressure admission ([presence-aware-concurrency.md section 8](../research/presence-aware-concurrency.md)) last, after a week of clean audit FP data.

Precondition, unchanged from the research doc: the queue's 56% non-success rate (M: 67 failed + 28 timed out of 171 finished jobs) has to be triaged before anything flips to block, and `enqueue --acp` has to land (it is on the pending TS ports list).

## 9. Rejected

- Banning `delegate_task` by transport: enforces a proxy, leaves app-typed and scheduled sessions uncovered.
- More regex shell guards: the bypass catalog in the research doc shows the class is unwinnable.
- PATH shims for agent CLIs: break version managers and T3's own launches.
- Separate macOS user for agents: right boundary, wrong cost for one laptop.
- Discounted or reaped seats for "idle" foreign sessions: reintroduces the idle judgement agents argue about; the wrapper lifetime plus audit classification handles it without a new adjudicator.
