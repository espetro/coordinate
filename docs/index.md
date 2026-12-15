---
title: Overview
description: Scale to 1,000 agents on hardware you own. Install coordinate, run your first job and connect your coding agents.
image: https://coordinated.pages.dev/docs/assets/social.png
---

# Scale agents on hardware you own

coordinate brings durable agents to the edge, from your laptop to your own servers. Hand off your whole backlog at once. coordinate runs as much as each machine can take and keeps the rest waiting, even through a crash or reboot.

```sh
curl -fsSL https://raw.githubusercontent.com/espetro/coordinate/main/install.sh | sh
coordinate daemon &
coordinate enqueue --shell -- 'pnpm test && pnpm build'
```

- [Getting started](getting-started.md): install coordinate and run your first job.
- [Coding agents](agents.md): teach your agents to use coordinate, and check that they do.
- [Concepts](concepts.md): how jobs run, wait, wake and recover.
- [Command reference](cli.md): every command, option and environment variable.
- [Machine output](machine-schema.md): the JSON records for scripts and agents.
- [Benchmarks](benchmarks.md): what was measured, and on which machine.
