---
"coordinate": minor
---

Agent enforcement surface: `scripts/coordinate-guard-install` wires the `coordinate-guard` PreToolUse hook into Claude Code and Devin configs (idempotent, `--dry-run`, `--uninstall`, `--mode warn` for soak), so agent sessions cannot spawn agent CLIs outside queue jobs. `install.sh` now installs the four helper scripts (`coordinate-seat`, `coordinate-seat-install`, `coordinate-guard`, `coordinate-guard-install`) alongside the binary, and the README leads with the session-density moat: thousands of agent sessions bounded by caps and parking, not by RAM.
