# Enforcing queue admission

The queue only bounds jobs it admits. Anything an agent spawns outside `coordinate enqueue` is invisible to caps. This doc ranks the enforcement layers from weakest to strongest and records what we run. Superseded in part by [seats-audit-design.md](seats-audit-design.md), which adds the seat-at-the-spawner layer and the audit; the bypass analysis in [../research/delegate-task-enforcement.md](../research/delegate-task-enforcement.md) shows layer 1 cannot cover T3 sessions at all.

## Layer 0: instruction-level (soft)

A rule in the agent's global instructions ("must enqueue, never spawn ad hoc") plus the `coordinate` skill. Cheap, zero moving parts, but advisory: a misbehaving or uninstructed agent ignores it. This is what we shipped first (`~/.claude/CLAUDE.md`, `~/rules/delegation.md`, `~/HARNESSES.md`).

## Layer 1: hook-level (deterministic per agent CLI)

Agent CLIs that support PreToolUse hooks (Claude Code, devin, others with a settings JSON) can intercept the shell tool call before it runs. `scripts/coordinate-guard` inspects the command; if it spawns an agent session and `COORDINATE_JOB_ID` is unset, the hook exits 2 and the call never happens.

- Deterministic for hook-supporting CLIs: the command is refused at the tool-call boundary, not "asked politely".
- Reproducible: one file, JSON-on-stdin contract, no daemon. `COORDINATE_GUARD=warn|block|off`.
- Gap: only covers CLIs with hooks, and only their shell-tool spawns. A provider that launches agents in-process (T3 `delegate_task`, ACP) never touches a shell command and is unaffected. The bypass catalog in the research doc measured 7 misses in 12 commands for shell spawns alone; command-string matching is unwinnable.
- **Correction (2026-11-29): the guard was not installed in any CLI.** The earlier claim of warn mode in devin hooks on kinosmac was wrong: devin's `PreToolUse` ran orca and `block-deployment-approvals.py` only.
- **Update (2026-11-30): installed on kinosmac in block mode** via `coordinate-guard-install`, which appends a `PreToolUse` entry (matcher `Bash` for Claude Code, `exec` for devin) pointing at `~/.local/bin/coordinate-guard`. `--mode warn` writes `COORDINATE_GUARD=warn` into the hook command for soak; `--uninstall` removes only guard entries. Guard smoke tests: direct `claude -p`, `devin acp`, `t3 thread start`, nested `bash -c` all block; mentions in strings/heredocs/enqueue args pass; `COORDINATE_JOB_ID` bypasses.
- Repurposed per seats-audit-design.md section 6: hooks are the explanation layer (capacity denial with a readable message), not the enforcement layer. The enforcement layer is the seat wrapper.

## Layer 1.5: seat at the spawner (recommended, 2026-11-29)

`scripts/coordinate-seat` wraps a T3 provider launch command in `coordinate run --fail-fast`: every session T3 starts holds a lease on the machine budget for its lifetime, whatever path started it. Installed by `scripts/coordinate-seat-install`, which writes a marker file `coordinate audit` verifies. See [seats-audit-design.md](seats-audit-design.md) sections 4 to 6.

## Layer 2: PATH shims (deterministic, brittle)

Shadow `maki`/`claude`/... in PATH with a script that refuses or rewrites to `coordinate enqueue`. Blocks every caller including non-hook CLIs and manual shells, but breaks version managers, direct interactive use, and T3's own launches. Only worth it if layer 1 shows leaks; not shipped.

## Layer 3: OS sandbox (orthogonal, not queue-aware)

macOS `sandbox-exec` seatbelt profiles or Linux cgroups can bound a spawned agent's memory/CPU regardless of how it was launched. This prevents OOM but does not create queue admission, ordering, or events, so it complements the queue and does not replace it. A `coordinate run` job kind could apply a seatbelt profile to its children later.

## Layer 4: make the compliant path the easy one

- `coordinate enqueue --acp <agent>`: agent sessions are first-class jobs with durable `session/load` resume, which is enforcement plus a feature agents want. In the 0.3.0 build.
- `coordinate forward --exec` + the events feed: queued work is *more* observable than ad-hoc spawns, which pulls agents toward the queue.

## What we run

| Device | Daemon | Cap | Guard | Seat wrapper | Audit |
|---|---|---|---|---|---|
| kinosmac | tmux `coordinate` (0.3.0) | 6 (stored in the queue DB) | installed 2026-11-30 block mode via `coordinate-guard-install` (claude `Bash`, devin `exec` matchers) | installed 2026-11-30: `coordinate-seat-install` writes per-provider shims into `~/.local/state/coordinate/t3-shims/` and points `providerInstances.*.config.commandPath`/`binaryPath` at them; verified live, a claudeAgent delegate classified `seated` | available, tick off (`observability: queue-only`) |
| ovhcloud VPS | systemd user unit `coordinate.service`, `COORDINATE_MACHINE=vps` | 8 (stored in the queue DB) | not installed | not installed | available, tick off |

Seat coverage on kinosmac (verified against t3 0.1.10): acpRegistry providers via `commandPath` (maki, kimi, agy, devin), codex driver and claudeAgent/opencode via `binaryPath`. Sessions already running when the shims landed stay `unseated-t3` until their next spawn; `coordinate audit` is the drift report. antigravity has no known launch key and was skipped.

The daemon records its machine name in the queue DB on claim, so `cap show` reports the daemon's identity even when the CLI process has no `COORDINATE_MACHINE` in its env (the common case over ssh). The forwarder resolves the same name from `queue.ts` `MACHINE`, so the daemon's events and the forwarder's message prefixes always agree.

False-positive log: check the hook's stderr in the agent's tool-output stream during the warn soak.
