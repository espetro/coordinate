---
title: Benchmarks
description: Measured coordinate results, with the machine and version behind each number.
image: https://coordinated.pages.dev/docs/assets/social.png
---

# Benchmarks

These results were measured (M) on a 6-core, 11 GB Linux VPS. The coordinate result files are in [`benchmarks/`](https://github.com/espetro/coordinate/tree/main/benchmarks), and each one records the machine's load and free memory. The [Rivet and Restate data](https://github.com/espetro/coordinate/tree/main/.agents/docs/data) is stored separately.

## coordinate

| Measure | Result (M) |
| --- | --- |
| Enqueue from the command line, median | 4.9 ms |
| Throughput, 60 trivial jobs at cap 6 | 69 jobs per second |
| Daemon memory at idle | 5.9 MB |
| Command start-up | 7 ms |
| Binary size | 3.9 MB (gnu), 4.9 MB (musl) |
| 10,000 parked jobs | about 3 MB of disk, no process |

The parked-job result comes from the earlier Python version, which used the same SQLite schema. The other results come from the TypeScript version. The parked jobs were waiting, so this result doesn't show how many agents can run at once.

## Other tools on the same host

| Measure (M) | coordinate | Rivet | Restate |
| --- | --- | --- | --- |
| Idle memory | 5.9 MB | 128 MB | 532 MB |
| 10,000 parked jobs | 3 MB on disk | 1,489 MB of memory | not run (851 MB at 1,000) |

Rivet and Restate are general frameworks for stateful services. This table compares their footprint, and its parked-job row compares disk use with memory use.
