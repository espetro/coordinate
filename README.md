<p align="center"><img src="docs/assets/social.png" alt="coordinate" width="640" /></p>

<h1 align="center">coordinate</h1>

<p align="center">Durable admission control for thousands of coding-agent sessions on the hardware you already have.</p>

<p align="center">
  <a href="https://github.com/espetro/coordinate/releases"><img src="https://img.shields.io/github/v/release/espetro/coordinate" alt="latest release" /></a>
  <a href="https://github.com/espetro/coordinate/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="license: Apache-2.0" /></a>
</p>

```sh
curl -fsSL https://raw.githubusercontent.com/espetro/coordinate/main/install.sh | sh

coordinate daemon &
coordinate service install    # systemd user unit / launchd agent instead of a shell &
coordinate enqueue --shell -- 'pnpm test && pnpm build'
coordinate status
coordinate events --follow
```

macOS and Linux use `install.sh` (it also installs the helper scripts: `coordinate-seat`, `coordinate-seat-install`, `coordinate-guard`, `coordinate-guard-install`); mise users can `mise use -g github:espetro/coordinate`. Windows (best-effort): `irm https://raw.githubusercontent.com/espetro/coordinate/main/install.ps1 | iex`.

`coordinate service install` sets up the daemon as a user-level service (systemd user unit on Linux, launchd agent on macOS; Windows is not supported yet), so it starts on login and survives PATH changes. `service status` and `service uninstall` manage it. See the [command reference](docs/cli.md).

## The moat: session density

Running 100 to 1000 agent sessions does not require 100 to 1000 idle processes. Agent processes are the scarce resource, so coordinate makes the operating system schedule them:

- **Caps decide what runs now.** Per-machine and per-repo caps, named slots, priorities, retries and deadlines. Everything else is a SQLite row waiting its turn, not a process holding RAM.
- **Parked sessions hold no process.** 10,000 parked jobs take about 3 MB of disk and zero resident memory.
- **The control plane is tiny.** The daemon idles at 5.9 MB and the whole tool is one ~4 MB binary, so the queue itself never becomes the bottleneck.
- **It is fast enough to be invisible.** Enqueue in ~5 ms and drain ~69 jobs per second on a 6-core VPS.
- **Jobs survive everything.** Jobs are SQLite rows; a crash or reboot expires a lease and the job runs again.

| Measured on the same 6-core VPS | coordinate | Rivet | Restate |
| --- | --- | --- | --- |
| Idle memory | 5.9 MB | 128 MB | 532 MB |
| 10,000 parked jobs | 3 MB on disk | 1,489 MB of memory | not run (851 MB at 1,000) |

Every number comes from a result file in [`benchmarks/`](benchmarks/).

## The enforcement surface

coordinate only bounds work that goes through it, so the release ships the pieces that make "through it" the default for agents:

- **Queue admission.** `coordinate enqueue` makes every background job and agent session a durable row; `enqueue --acp` runs agent sessions that resume the same session after a daemon restart.
- **Seats.** `coordinate run --key machine:<name> -- <agent>` wraps a session in a lease on the device budget, so seats and queued jobs compete for the same capacity. `coordinate-seat-install` wires T3 provider launches through the seat wrapper, and `coordinate audit` classifies every resident session as queued, seated, parked, unseated-t3 or ad-hoc.
- **The guard.** `coordinate-guard` is a PreToolUse hook that blocks agent-CLI spawns outside queue jobs; `coordinate-guard-install` wires it into Claude Code and Devin in one command (`--dry-run` first, `--mode warn` to soak).
- **Drift visibility.** `[observability] mode = "full"` in `config.toml` makes the daemon audit resident sessions itself and emit `session_drift` events when the drift set changes.

## Make your agents use it

coordinate only bounds work that goes through the queue. To get agents to enqueue instead of spawning processes ad hoc:

1. **Give them the skill** — copy [`skills/coordinate/SKILL.md`](skills/coordinate/SKILL.md) into your agent's skills directory (e.g. `~/.agents/skills/coordinate/`). It teaches when to queue vs. stay interactive, plus every verb.
2. **Add one rule** to your agent's global instructions (e.g. `~/.claude/CLAUDE.md`, `AGENTS.md`):

   > All background/headless agent sessions and batch jobs on this machine MUST be enqueued as `coordinate` queue jobs (`coordinate enqueue`), never spawned ad hoc — queue caps are the device OOM control. Only interactive, user-watched work may run outside the queue.

3. **Hard enforcement** — run `coordinate-guard-install` to wire the PreToolUse guard into Claude Code and Devin (`--dry-run` first; `--mode warn` annotates instead of blocking while you soak it). For T3 Code, run `coordinate-seat-install --dry-run` then for real to seat every provider launch. See `.agents/docs/enforcement.md` for the full spectrum from instruction-level to OS-level.

## Docs

- [Architecture](ARCHITECTURE.md)
- [Command reference](docs/cli.md)
- [Benchmarks](benchmarks/)
- [Enforcement design](.agents/docs/enforcement.md)
- [Agent skill](skills/coordinate/SKILL.md): copy it into your agent's skills directory
- [Extension skill](skills/coordinate-extensions/SKILL.md): building on the event stream (`forward --exec`, `events --follow`)
- [Contributing](CONTRIBUTING.md)

## Ecosystem

- [scriptc](https://github.com/vercel-labs/scriptc) — the TypeScript-to-binary compiler coordinate is built with
- [cutils](https://github.com/sigilco/cutils) — `@cutils/sqlite` and `@cutils/cli`, the scriptc-compilable packages under the hood
- [cauce](https://github.com/espetro/cauce) — sibling single-binary tool for agents

## License

[Apache-2.0](LICENSE). Copyright 2026 Joaquin Terrasa & contributors.
