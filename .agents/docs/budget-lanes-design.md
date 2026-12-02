# Design: budget lanes and fractional costs

Date: 2026-12-01. Extends [seats-audit-design.md](seats-audit-design.md) §4 and [toolcaps-design.md](toolcaps-design.md).

## Problem

The machine key (`machine:<name>`) is one flat pool: a deterministic reddit-download script and an interactive ACP session compete for the same unit with the same admission semantics. On 2026-12-01 five queued batch jobs plus five resident seats consumed the whole cap of 10, and the seat wrapper's `--fail-fast` turned "machine busy" into "provider process exited with code 4" — the session a human was waiting on lost to scripts that could have waited forever.

## Decisions

| # | Decision | Why |
|---|---|---|
| L1 | One device budget stays; lanes are subcaps of it, not separate pools | The flat cap is the OOM control (global rules); fragmenting it loses the invariant |
| L2 | `[lanes] name = limit` in config; a job claims the lane named by `--lane`, or its own kind when a lane of that name exists (acp jobs need no flag) | Config-enforced, not caller-enforced (D1 lesson); no flag to forget |
| L3 | A lane's limit doubles as the cost its claims spend on the machine key; unlaned claims spend 1 | One knob; fractional limits give cheap work sub-unit costs |
| L4 | A spent lane blocks only its own class; claim() skips and keeps walking | A saturated batch lane can never starve seats |
| L5 | Costs are positive multiples of 0.25, enforced at parse time (CLI flags, [slots], [lanes]) | 0.25 = 2^-2, exactly representable, so SUM(cost) never drifts and the FIFO head-fit guarantee in drainWaits stays monotonic. 0.1/0.2 would drift |
| L6 | Seats cost 1, hardcoded in the wrapper, no override | "cap N = N sessions" stays a true sentence |
| L7 | Seat admission queues (no --fail-fast in the wrapper); explicit --fail-fast stays for deny-semantics callers; coordinate-unreachable runs the provider unseated with an audit line | The original incident: deny was the wrong default for interactive sessions; degraded mode keeps sessions starting when coordinate is down |
| L8 | INTEGER-typed cost DDL on existing DBs is left alone (affinity stores REAL fine); new schema declares REAL; doctor asserts SUM(cost) works | The codebase's cast-crash lesson: DDL migrations are the risk, not affinity |

## Rejected

- Dynamic costs ("fraction up to matching a session"): breaks FIFO monotonicity — a waiting job whose cost grows can become ungrantable at the head and stall every waiter behind it (the exact starvation drainWaits' doc comment rules out).
- Compare-time rounding: masks drift instead of preventing it; granularity at parse time is the fix.
- Forcing a REAL migration: rebuilds the table for nothing; affinity already behaves.
- Separate queues per class: loses the shared OOM budget that justifies seats at all.
