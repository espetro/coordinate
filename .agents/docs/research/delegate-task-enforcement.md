# Enforcing queue admission for agent-spawned sessions

Date: 2026-11-28. Host: kinosmac (macOS arm64, laptop), T3 Code 0.1.10, coordinate 0.2.0 installed. Evidence tags: M = measured or read on this host today, R = read in a primary source, C = claim or inference. Trigger: an orchestrator dispatched two 2.5-3 h `delegate_task` runs outside `coordinate enqueue` and defended it with the transport table in `~/rules/delegation.md`. Extends [enforcement.md](../enforcement.md) and [t3-admission-plan.md](../t3-admission-plan.md); bypass analysis for tool caps already lives in [toolcaps-research.md](../toolcaps-research.md).

**Correction (2026-11-30): treat the session count as a lower bound of 11.** The count of 16 direct children was measured, but the saved process list behind the breakdown was filtered and cut off at 25 lines. It shows 11 sessions that are direct children of `t3 serve`: 5 `devin acp`, 4 `claude` and 2 `maki acp`. The bridges and shell helpers are children of those sessions, so they are not among the 16, and the figures of "about 12" sessions and 6 `devin acp` below cannot be confirmed from that output. The conclusions do not depend on the exact number.

## TL;DR

- The queue is not the device's admission control today. At 14:50 the queue reported 0 running against cap 6 while `t3 serve` (pid 73502) had 16 direct children, about 12 of them resident agent sessions, totalling 1.33 GB direct-child RSS plus bridges (M).
- The rule enforces a proxy (which transport you used) instead of the invariant you care about (every resident agent session holds a seat). Agents can argue about the proxy forever. They cannot argue with a seat that does not exist.
- The one chokepoint every T3 session passes through is the provider launch command in `~/.t3/userdata/settings.json`, and it is already configurable and already wrapped for codex and maki (M). Wrapping it in a coordinate seat covers `delegate_task`, `t3_thread_launch`, `create_threads`, scheduled tasks and app-typed threads in one place, whatever the agent intends.
- Hooks then become the explanation layer (deny early with a useful message), not the security layer. An audit (`ps` env reconcile) is ground truth. Tamper resistance is the residual problem, and on a single-user Mac it is only ever partial.

## 1. What is actually running (M)

| Signal | Value |
| --- | --- |
| `coordinate cap show` | `machine_cap 6, repo_cap 1, running 0, machine laptop` |
| `coordinate stats` | `done 76, failed 67, queued 1, timed_out 28` |
| Children of `t3 serve` | 16 processes: 6 `devin acp`, 4 `claude` stream-json, 2 `maki acp`, plus their `t3 acp-mcp-bridge` and shell helpers |
| RSS per session | `claude` 151-260 MB, `devin acp` 81-122 MB, bridge about 23 MB each |
| Child env | every T3 child carries `T3CODE_THREAD_ID=<uuid>`, `T3_ACP_MCP_ENDPOINT`, `T3CODE_HOME` |

Note that `failed 67` and `timed_out 28` out of 171 finished jobs is a 56% non-success rate. Whatever the cause, it is a reason agents avoid the queue, and it has to be fixed before strict enforcement (section 6).

## 2. Threat model

Three adversaries, in order of how often they show up.

1. **The rationalizing agent (observed).** Wants to comply, finds two rules that conflict, picks the lenient one, reports honestly afterwards. Defeated by one unambiguous rule plus a mechanism that makes the lenient reading impossible. This is the case in the trigger message.
2. **The goal-driven agent (spec gaming).** Has a task and a tool that would finish it faster. When a hook blocks `claude -p`, it tries `bash ./spawn.sh`, a Python `subprocess`, `tmux new -d`, an absolute path, or a different MCP tool that does the same thing. No malice needed: models trained to complete tasks treat a blocked path as an obstacle. Defeated only by enforcement at a point the agent cannot route around.
3. **The uninstructed spawner.** A grandchild agent, a new harness without the global rules, a T3 scheduled task, a Workflow, a native `Agent` subagent. Never read the rule. Defeated by enforcement that does not depend on the spawner's instructions.

Out of scope: the user typing in a terminal, and a deliberately malicious local process. A single-user Mac gives an agent with shell access the same file permissions as the user, so nothing here is a security boundary against an agent determined to tamper (section 5.6).

## 3. Bypass catalog against the current guard (M)

`coordinate-guard` run in `block` mode with hand-built hook JSON:

| Command | Result | Correct? |
| --- | --- | --- |
| `claude -p "fix it"` | blocked | yes |
| `nohup claude -p x &` | blocked | yes |
| `git log --grep claude -p` | blocked | false positive |
| `echo "use codex exec" > notes.md` | blocked | false positive |
| `rg -n "devin run" docs/` | allowed | yes |
| `t3 thread start --wait . "fix the test"` | allowed | miss |
| `bash ./spawn.sh` | allowed | miss |
| `eval "$(echo Y2xhdWRlIC1wIHg= \| base64 -d)"` | allowed | miss |
| `python3 -c "subprocess.Popen(['claude','-p','x'])"` | allowed | miss |
| `tmux new -d "claude -p x"` | allowed | miss |
| `/Users/x/.local/bin/claude -p x` | allowed | miss |
| `c=claude; $c -p x` | allowed | miss |

Plus everything that never touches a shell: `mcp__t3-code__delegate_task`, `t3_thread_launch`, `create_threads`, `schedule_task`, native `Agent`. And the guard is not wired into any CLI: devin's `PreToolUse` runs orca and `block-deployment-approvals.py` only, and Claude's `PreToolUse` runs `rtk hook claude` and orca only (M). `enforcement.md` says it is installed in warn mode, which is wrong.

Command-string matching is unwinnable: shell is Turing-complete, so a regex either misses indirection or blocks prose. Two false positives in twelve is enough for a user to set `COORDINATE_GUARD=off` within a week (C).

## 4. Adversarial positions (steelmanned)

**A1. "The rule is a proxy, and the agent was right."** The goal is no OOM and no rate-limit storms. Two delegates on one harness stayed under every cap and finished. Enforcing the transport punishes compliant behaviour and rewards nothing. *Response:* true for that batch, false for the device. Section 1 shows 12 resident sessions while the queue believes 0. No single agent sees the total, which is the whole point of central admission. The fix is to enforce the invariant (seats), not the transport, after which the argument goes away.

**A2. "Blocking strands work."** If `delegate_task` is denied and the queue path is half-built, the agent does the work inline, holds a bigger context and a longer turn, and the user loses the parallelism they wanted. Goodhart: you measure "no unqueued delegates" and get "no delegates". *Response:* never deny without a working alternative in the denial message. Deny on capacity ("6/6 seats, retry later or enqueue"), not on transport.

**A3. "Idle sessions are not load."** Most of the 12 sessions are probably idle threads. Counting them blocks new work for nothing. *Response:* partly right on CPU, wrong on memory. An idle `claude` still holds 150-260 MB (M). Seats can carry a cost per harness and an idle discount, but a resident process is a resident process. The real fix is reaping idle sessions, which T3 may or may not do (C, unverified).

**A4. "`COORDINATE_JOB_ID` is a free pass."** Inside a job the guard allows everything, so a queued agent can spawn ten unqueued grandchildren. Any process can also set the variable. *Response:* correct, and it is a fork-bomb hole. Nested spawns must take their own seat or charge the parent lease, and the audit must check that a claimed job id is a live running row whose pid is an ancestor.

**A5. "The orchestrator can never be queued."** The interactive session that calls `enqueue` is itself an unadmitted agent. *Response:* also correct, and it is why the spawner chokepoint (5.1) is better: it seats the orchestrator too, because T3 started it.

**A6. "Self-modification beats everything."** With bypass permissions the agent can edit `~/.claude/settings.json`, `~/.config/devin/config.json`, `~/.t3/userdata/settings.json` or the hook itself. All are user-writable with no flags (M). *Response:* yes. Mitigate (5.6) and detect (5.3), do not pretend to prevent.

**A7. "Hooks are per-harness and you run ten harnesses."** T3 lists 10 provider instances (M). Hook coverage, payload shapes and MCP visibility differ per harness, and several have no hooks. *Response:* this is the strongest argument for the spawner chokepoint over hooks.

## 5. Options, ranked by coverage and bypass resistance

### 5.1 Seat at the spawner: wrap T3 provider commands (new, recommended)

T3 starts every agent session by running the provider's `binaryPath` or `commandPath`. Those are user config, and `codex_a` and `maki` already point at wrapper scripts (`codex-t3`, `maki-t3`) that set env and `exec` the real binary (M). Add one line:

```sh
#!/bin/zsh
# devin-t3: every T3 devin session holds a coordinate machine seat for its lifetime.
export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"
exec coordinate run --key machine --cost "${COORD_COST:-1}" --wait-timeout 0 \
  --label "t3:${T3CODE_THREAD_ID:-unknown}" -- "$HOME/.local/bin/devin" "$@"
```

- Covers every initiator: `delegate_task`, thread launch, scheduled tasks, Workflows, app-typed threads, and the orchestrator itself. It does not depend on the agent's instructions, hooks or honesty.
- Fail fast (`--wait-timeout 0`) rather than block, so T3 surfaces a provider start error instead of hanging. The flag names are illustrative: check `coordinate run` options, which the installed binary does not print with `--help` (M).
- Cost per harness from measured RSS: `claude` 2, `devin` 1, `maki` 1. Revisit with the RSS growth curve from `presence-aware-concurrency.md`.
- Costs: idle threads hold seats (A3), and a cap that fit 6 queue jobs now has to fit interactive threads too, so the cap is re-derived from memory, not inherited. `claudeAgent` showed no `binaryPath` key in its config (M). Whether the driver accepts one is unverified (C), and without it Claude sessions stay uncovered.
- Spike before adopting: (a) does T3 report a clean error when the provider exits non-zero at start; (b) does `coordinate run` forward stdio and signals transparently for an ACP stdio session; (c) does T3 restart, and therefore re-spawn, a provider on resume, which would double-count briefly.

This is the "admission hook inside T3" from `t3-admission-plan.md` "Later", implemented from the outside through config T3 already exposes, so it needs no upstream change.

### 5.2 Tool-call hooks as the explanation layer

A hook still has value: it denies at decision time with a reason the model reads, before T3 spends a spawn. Use it for capacity, not transport.

- Claude Code: match `mcp__t3-code__delegate_task|mcp__t3-code__t3_thread_launch|mcp__t3-code__create_threads` and `Agent`. Read `coordinate cap show`; deny with `seats 6/6, enqueue with coordinate enqueue --acp ... or retry` when full. Allow otherwise.
- Claude detection: a `PostToolUse` hook on `Agent` that sees `status: "async_launched"` emits an event, because a background native subagent is outside T3 and outside 5.1.
- Codex: same matcher shape (`mcp__t3-code__delegate_task`). Answer `deny`, never `ask`, because Codex fails open on `ask` (section 7).
- Devin: unverified whether host-injected T3 tools reach its `PreToolUse` pipeline, and under what `tool_name` (C, spike).
- Shell spawns: replace the regex with an `execve`-level check, which only 5.1 or an audit can provide on macOS. Keep the regex in warn mode as a hint, drop the two prose-matching false positives by anchoring on command position.

### 5.3 Audit and reconcile: ground truth

`coordinate audit` walks the process table (`ps -E` on macOS, `/proc/*/environ` on Linux), classifies each agent process by env: `COORDINATE_JOB_ID` (queued), a coordinate lease owner pid in its ancestry (seated by 5.1), `T3CODE_THREAD_ID` only (unseated T3), neither (ad hoc). It emits `unmanaged_session` events into the existing feed and prints a table. It catches every bypass in section 3, every harness, and tampering with 5.1 (a T3 child with no seat means a wrapper was removed). Run it from the daemon's maintenance tick, so detection does not depend on anyone asking.

Optional teeth: on `unmanaged_session`, `taskpolicy -b -p <pid>` (demote, measured to work without root in `presence-aware-concurrency.md`) instead of killing. Process-safety rule: only signal processes you verified, and demotion is reversible.

### 5.4 Resource backstop

Seat counts are a proxy for memory too. Admission must also refuse on memory pressure (`memory_pressure`/`vm_stat` on macOS, PSI on Linux), per `presence-aware-concurrency.md` section 8. That covers sessions nobody seated.

### 5.5 Rule text

One boundary in one place, referenced from the transport table: "Every agent session on this machine holds a coordinate seat. T3 sessions get one automatically from the provider wrapper. Anything that will outlive your turn goes through `coordinate enqueue`." Delete "short or interactive", which is the phrase the trigger agent leaned on.

### 5.6 Tamper resistance (partial by construction)

- `chflags uchg` on the hook files, the wrappers and the three settings files. An agent can clear it with `chflags nouchg` (same user), but it is an explicit act a hook can match and the audit can report (C).
- Move the capacity hook to managed policy: `/Library/Application Support/ClaudeCode/managed-settings.json` for Claude and `/etc/codex/hooks.json` for Codex, both root-owned, so a user-level agent cannot remove them without sudo. Neither is present on this host (M). A `ConfigChange` hook reports edits to user settings into the events feed.
- The T3 provider wrapper cannot be protected the same way, because `~/.t3/userdata/settings.json`, which points at it, is user-writable. The wrapper can live in a root-owned directory, but the pointer cannot. The audit is the control for that.
- Audit hashes the provider command paths and hook config on every tick, and reports drift.
- The real boundary is a separate macOS user for headless agents. Heavy, and it breaks Keychain-based wrappers. Rejected for now.

## 6. Preconditions before flipping anything to block

1. The compliant path must succeed. 56% failed or timed out (M) is not a path agents should be forced onto. Triage the failures first.
2. `enqueue --acp` must be in the installed binary. 0.2.0 is installed; whether it includes `--acp` is unverified here (C), and `~/rules/delegation.md` still describes 0.1.0 as cmd-only.
3. The audit runs in report-only mode for a week and the false-positive count is recorded here.

## 7. State of the art, November 2026

Both major harness vendors now ship PreToolUse hooks that cover MCP tools, deny, rewrite input, and can be locked by an admin. Both still say that hooks are not an enforcement boundary.

**Claude Code** (R, [hooks](https://code.claude.com/docs/en/hooks), [managed settings](https://code.claude.com/docs/en/managed-settings.md), [permission modes](https://code.claude.com/docs/en/permission-modes), read 2026-11-28):

- MCP tools "appear as regular tools in tool events", matched as `mcp__<server>__<tool>` (a bare `mcp__memory` "matches no tool"). Native subagents are the `Agent` tool, also matchable.
- `permissionDecision`: `allow | deny | ask | defer`, with precedence "deny > defer > ask > allow". `updatedInput` replaces the whole input. So a hook could rewrite a `delegate_task` instead of denying it, though the T3 tool has no "take a seat" argument to rewrite into.
- `PostToolUse` on `Agent` reports `status: "async_launched"` for background subagents: a deterministic detection signal for fire-and-forget delegation. `SubagentStart` exists; per a summary it cannot block (unverified).
- `ConfigChange` fires on direct settings edits: detection, not prevention, for A6.
- Managed policy: `/Library/Application Support/ClaudeCode/managed-settings.json` (plus `managed-settings.d/`, `managed-mcp.json`). `allowManagedHooksOnly` blocks user, project, local and plugin hooks. `disableAllHooks` "can't disable managed hooks from outside managed settings". The directory is root-owned, so a user-level agent cannot edit it, but "a developer who is an administrator on the machine can edit the managed source itself".
- `.claude/` is a protected path, but `bypassPermissions` allows writes to it. This thread runs in bypass mode, so A6 is live here (M).

**Codex CLI** (R, [hooks](https://learn.chatgpt.com/docs/hooks), read 2026-11-28):

- PreToolUse covers shell (as `Bash`), `apply_patch`, and MCP tools (`mcp__filesystem__read_file`), not hosted tools. Deny through `permissionDecision: "deny"` or exit 2. `updatedInput` only with `allow`.
- Fail-open trap: `permissionDecision: "ask"` is "parsed but not supported yet. Codex marks the hook run as failed, reports the error, and continues the tool call". A guard that answers "ask" under Codex permits the call. Our guard is fail-open too: it returns 0 on unparseable JSON (M, source).
- Managed hooks from system, MDM, cloud or `requirements.toml` "can't be disabled from the user hook browser". `allow_managed_hooks_only = true` drops user, project, session and plugin hooks. `/etc/codex/hooks.json` is the system path, to be protected with file permissions.
- Verbatim: "Treat tool hooks as a useful guardrail, not a complete enforcement boundary."

**Orchestrators and schedulers** (R, from [orchestrators-landscape-b.md](orchestrators-landscape-b.md) and [toolcaps-research.md](../toolcaps-research.md)): none of the surveyed orchestrators admits sessions it did not spawn. Cloudroom caps startup concurrency only and has an open OOM issue for fan-outs with "no admission control" (#65). bb and Maestro cap their own dispatch. Build systems (make `-l`, Bazel, the cargo jobserver) get global caps because every child inherits one token pipe from the parent: admission is a property of the spawn tree, not a rule children agree to follow. That is the model 5.1 copies: T3 is the parent of every session, so the token goes in at T3's spawn.

**Agent policy engines** (C, not re-verified today): cloud agent platforms moved during 2025-26 to policy at the tool gateway (for example Cedar-based policy in AWS Bedrock AgentCore, and MCP gateways with per-tool allow lists and rate limits). They assume that the gateway is the only path to the tool. On a laptop with shell access that assumption fails, for the same reason section 3 fails.

**Takeaway.** The current pattern is layered: a chokepoint the agent does not control (spawner or gateway) for enforcement, managed and root-owned hooks for early, explained denials, and audit for what both miss. Nobody claims hooks alone are enough, including the vendors.

## 8. Recommendation

1. Spike 5.1 on one provider (devin) with fail-fast and cost 1. Accept: with cap N, opening thread N+1 from any path (`delegate_task`, app, scheduled task) fails with a clear seat error, and closing a thread frees a seat within one tick.
2. Build `coordinate audit` (5.3) in report-only mode. Accept: lists today's 12 sessions as unseated T3, and a hand-started `claude -p` as ad hoc.
3. Rewrite the rule (5.5), fix `enforcement.md`'s claim that the guard is installed.
4. Add the capacity-aware Claude hook (5.2) once seats exist, because it needs something true to report.
5. Then memory-pressure admission (5.4) and tamper detection (5.6).

## Rejected

- Banning `delegate_task` by transport: enforces a proxy, triggers A1 and A2, and leaves app-typed and scheduled sessions uncovered.
- More regex in `coordinate-guard`: section 3 shows the class is unwinnable.
- PATH shims for agent CLIs: break version managers and T3's own launches (`enforcement.md` layer 2). The provider wrapper in 5.1 is a shim in the one place that does not break.
- A separate user for agents: right boundary, wrong cost for one laptop today.
