<p align="center"><img src="marketing/animated-queue.svg" alt="coordinate" width="160" /></p>

<h1 align="center">coordinate</h1>

<p align="center"><strong>Scale to 1,000 agents on hardware you own.</strong></p>

<p align="center">
  <a href="https://coordinated.pages.dev">Website</a> ·
  <a href="https://coordinated.pages.dev/docs/">Docs</a> ·
  <a href="https://github.com/espetro/coordinate/releases">Releases</a>
</p>

<p align="center">
  <a href="https://github.com/espetro/coordinate/releases"><img src="https://img.shields.io/github/v/release/espetro/coordinate" alt="latest release" /></a>
  <a href="https://github.com/espetro/coordinate/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="license: Apache-2.0" /></a>
</p>

coordinate brings durable agents to the edge, from your laptop to your own servers. Hand off your whole backlog at once, and anything still waiting will survive a crash or reboot.

## Get started

On macOS or Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/espetro/coordinate/main/install.sh | sh
coordinate setup --service
coordinate enqueue --shell --follow -- 'pnpm test && pnpm build'
coordinate metrics
```

Run `coordinate setup` to see which coding agents it found and what is left to connect.

For mise or Windows, see the [install guide](docs/getting-started.md).

## Connect your agents

Add the [coordinate skill](skills/coordinate/SKILL.md) to your coding agent so it knows how to hand off work. `coordinate setup --guard` stops Claude Code and Devin from starting agents outside the queue. The [agent guide](docs/agents.md) covers the full setup.

## Learn more

- [Concepts](docs/concepts.md)
- [Command reference](docs/cli.md)
- [Benchmarks](docs/benchmarks.md)
- [Contributing](CONTRIBUTING.md)

Built with [scriptc](https://github.com/vercel-labs/scriptc) and [cutils](https://github.com/sigilco/cutils). See also [cauce](https://github.com/espetro/cauce), another single-binary tool for agents.

[Apache-2.0](LICENSE). Copyright 2026 Joaquin Terrasa & contributors.
