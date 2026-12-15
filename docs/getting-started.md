---
title: Getting started
description: Install coordinate on macOS, Linux or Windows and run your first job.
image: https://coordinated.pages.dev/docs/assets/social.png
---

# Getting started

## Install

On macOS (arm64 and x64) and Linux (x64):

```sh
curl -fsSL https://raw.githubusercontent.com/espetro/coordinate/main/install.sh | sh
```

This installs `coordinate` in `~/.local/bin`, along with four helper scripts for [coding agents](agents.md). Pass `--no-scripts` to skip the helpers.

With mise, run `mise use -g github:espetro/coordinate` instead.

Windows support is best effort:

```powershell
irm https://raw.githubusercontent.com/espetro/coordinate/main/install.ps1 | iex
```

## Start the daemon

The daemon runs the jobs. Start one on each machine that should do work.

```sh
coordinate daemon &
```

On macOS and Linux, you can install it as a service that starts at login instead:

```sh
coordinate service install
```

## Run your first job

Enqueue a command. coordinate prints the job id.

```sh
coordinate enqueue --shell -- 'pnpm test && pnpm build'
```

Watch it run.

```sh
coordinate status        # every job (historical TSV)
coordinate status 1      # one job as JSON, payload decoded
coordinate jobs --json   # canonical v1 machine records, one JSON object per line
coordinate stats         # counts per state
coordinate events --follow
```

Next, [set up your coding agents](agents.md).

## Where things live

Each machine keeps its own database at `$XDG_STATE_HOME/coordinate/queue.db`, which is `~/.local/state/coordinate/queue.db` by default. Set `COORDINATE_DB` to use another file. Never share one database file between machines.
