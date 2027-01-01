# Changelog

All notable changes to coordinate are documented here. This file is generated and maintained by [changesets](https://github.com/changesets/changesets); entries before 0.3.0 were reconstructed retroactively from the release history.

## 0.7.5

### Patch Changes

- 360004b: Fix two defects found during the 0.7.4 rollout. `coordinate cap set --machine-cap` wrote the cap into the machine-name setting (`machine`), so the recorded identity was lost and the cap never changed; `--repo-cap` had the same key confusion. Both now write their own setting key. `coordinate daemon restart` killed healthy running jobs one lease TTL after the handoff: the old daemon left its leases to expire and the new daemon's reaper killed the surviving process groups. A clean stop now releases its running jobs back to the queue with their process group and attempt counter intact, and the next daemon adopts a surviving process group instead of spawning a second attempt beside it.

## 0.7.4

### Patch Changes

- 16683d9: Fix `coordinate tui` exiting after its first frame: the dispatch handler resolved before the app exited, so `main()` killed the process immediately. The TUI now stays alive until quit and propagates the app's exit code. Also adds a `?` help dialog listing the keybindings and configured hooks, and a pty regression test that fails if the TUI exits before `q` arrives.

## 0.7.3

### Patch Changes

- a3ee8d1: Fix the release pipeline's darwin-arm64 native smoke job: build the SQLite shim archive with libtool so a GNU ar earlier in PATH cannot produce an archive Apple's linker cannot read.

## 0.7.2

### Patch Changes

- df4fabe: Modernize the toolchain and TUI: all JavaScript migrated to TypeScript, scriptc bumped to 0.5.2, and the terminal UI rewritten on `tui` with a filter field, mouse support, dialogs and drawn keybinding help.

## 0.7.1

### Patch Changes

- 6e7b4c0: Fix the compiled daemon failing to start with `expected string at $[0], got null`. The library hands an absent optional positional over as null, and the native binary's type claim rejects it before the string cast; the daemon handler now normalizes the slot before indexing.

## 0.7.0

### Minor Changes

- 25a0681: Move the whole CLI surface onto @cutils/cli 0.9.0: the argv parser, the help screens and the did-you-mean block all live in the library now.

  `enqueue` and `run` capture the command with the library's remainder args, so a dash-leading command works without `--`. The group verbs (`lease`, `agent`, `cap`, `dead`, `service`) are nested command trees with a help screen per sub-verb, and `daemon` answers `--help` without touching the running daemon. A verb that does not exist exits 1 with a did-you-mean block, so `coordinate statu` points at `status` and `stats`.

  The local sectioned help renderer and the argparse-style remainder pre-split are gone, along with roughly 750 lines of hand-rolled argv parsing.

## 0.6.0

### Minor Changes

- 2137545: Every verb now has a real help screen.

  - `coordinate --help` lists the verbs; `coordinate <verb> --help` documents one verb with its usage, arguments, options and examples. A group verb has a screen per sub-verb, so `coordinate lease acquire --help` documents the acquire call. `help <verb>` prints the same screen.
  - The screens are plain text when piped (no ANSI escapes), wrap at 90 columns and end with a `LEARN MORE` pointer to the command reference, so agents read them without a terminal.
  - `enqueue` and `run` keep the argparse REMAINDER shape: `enqueue ls -la`, `enqueue -- -odd-binary` and `run pytest -x` all capture the command verbatim.
  - `--slot` is truly repeatable: `--slot tool:vitest --slot tool:tsc` claims both keys.
  - `--help` and `-h` exit 0 on every verb; the CLI with no arguments still prints the root screen and exits 1.

## 0.5.0

### Minor Changes

- Budget lanes and fractional lease costs, and a safer seat admission default. `[lanes]` in config.toml gives one class of work a subcap of the machine budget (a job claims the lane named by `--lane`, or its kind when a lane of that name exists, so `acp` jobs take the `acp` lane without a flag); a spent lane blocks only its own class, so batch scripts can no longer starve interactive seats. Costs and slot limits are positive multiples of 0.25 — exact in binary floating point, so `SUM(cost)` never drifts and the FIFO head-fit guarantee holds — enforced at parse time with the rule text. Seats stay cost 1 (the seat is the unit of budget). The T3 provider seat wrapper no longer passes `--fail-fast`: a full machine queues the session instead of exiting 4 with `seat_unavailable`, `--fail-fast` remains opt-in for deny semantics, and when coordinate itself is unreachable the wrapper runs the provider unseated with a `coordinate_unavailable` audit line instead of blocking session start.

## 0.4.1

### Patch Changes

- Fix release binaries reporting a stale `--version`: `release.yml` now stamps `src/version.ts` from the tag before invoking scriptc (local builds already did this in `scripts/build-bin.sh`). `.changeset/config.json` sets `privatePackages.version` so the private root package actually receives version bumps from `changeset version`.

## 0.4.0

### Minor Changes

- e1d0fba: Agent enforcement surface: `scripts/coordinate-guard-install` wires the `coordinate-guard` PreToolUse hook into Claude Code and Devin configs (idempotent, `--dry-run`, `--uninstall`, `--mode warn` for soak), so agent sessions cannot spawn agent CLIs outside queue jobs. `install.sh` now installs the four helper scripts (`coordinate-seat`, `coordinate-seat-install`, `coordinate-guard`, `coordinate-guard-install`) alongside the binary, and the README leads with the session-density moat: thousands of agent sessions bounded by caps and parking, not by RAM.
- f43ca4f: Session seats and drift observability: `coordinate audit` classifies resident agent sessions (queued, seated, parked, unseated-t3, ad-hoc) from the process table and the queue's own rows; `[observability] mode = "full"` in config.toml makes the daemon audit on a tick and emit `session_drift` events when unseated sessions appear (default `queue-only`). `coordinate run --fail-fast --label` takes a seat and refuses instead of queueing when the device budget is full, which is what the new T3 provider seat wrapper (`scripts/coordinate-seat`, installer `coordinate-seat-install`) uses so every T3 session holds a lease for its lifetime.

## 0.3.0

### Minor changes

- Tool concurrency surfaces: weighted-semaphore leases (`coordinate lease acquire/release/refresh/cancel/list/waits`) with durable FIFO wait queues, deadlines and cancellation, working daemonlessly through SQLite.
- `coordinate run` enforcement adapter: classifies heavy tool runs (vitest, tsc, cargo, docker, package installs), acquires the lease, babysits long runs and releases at exit. Jobs and external sessions share one accounting space.
- Entity mailbox: `coordinate send`/`inbox` with dedupe keys, future-deliver alarms, dead-lettering for dead owners and wake-carries-data for parked jobs. Agent registry verbs (`coordinate agent register/heartbeat/list/unregister`).
- Observability: per-job output capture with `coordinate logs`, per-attempt files under the state directory.
- Daemon handoff replaces the self-updater: `coordinate daemon restart` (explicit) and binary-change auto-swap (implicit — `mise upgrade` alone now upgrades the daemon). Binary acquisition belongs to package managers; coordinate never self-downloads.
- Graceful daemon shutdown releases the daemon row, so replacements take over near-instantly.

## 0.2.1

### Patch changes

- ACP registry fixes, TUI, read model, surface test phases (see PRs #26-#30).

## 0.2.0

### Minor changes

- TypeScript/scriptc port ships as the primary implementation; surfaces design phases 1-2.
