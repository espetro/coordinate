# Scripts

Run them from anywhere. Each script changes to the repo root first.

| Script | What it does |
| --- | --- |
| `build-bin.sh` | Builds the release binaries with scriptc into `dist/`. Linux x64 builds gnu and musl, and macOS builds both arm64 and x64 |
| `build-darwin-sqlite.sh` | Builds the SQLite archive for a macOS target with zig, for cross-compiling |
| `build-win-shim.sh` | Builds the SQLite archive for Windows with zig |
| `build-win.sh` | Cross-compiles the Windows binary from Linux |
| `build-win-chkstk.sh` | Builds the Windows stack probe object from `win/chkstk.c`. `build-win.sh` runs it when the object is missing |
| `build-sqlite-shared.sh` | Builds the shared SQLite library that the Node test path loads. `pnpm test` runs it when the library is missing |
| `zigcc-wrap` | A wrapper that restores the `zig cc` driver scriptc invokes |
| `build-site.mjs` | Builds the landing page and docs into `site/`. `pnpm docs:build` runs it |
| `release-tag.mjs` | Creates and pushes the `v<version>` tag if it does not exist. The release flow runs it |
| `coordinate-seat` | Seat wrapper: runs a command under a `machine:` lease so the session counts against the device budget. Used as the T3 provider launch shim |
| `coordinate-seat-install` | Rewrites T3 `providerInstances` launch keys to point at generated seat shims under the coordinate state dir. `--dry-run` first |
| `coordinate-guard` | PreToolUse hook that blocks agent-CLI spawns outside coordinate jobs. `COORDINATE_GUARD=warn` annotates instead of blocking |
| `coordinate-guard-install` | Wires `coordinate-guard` into Claude Code and Devin hook configs. `--dry-run`, `--uninstall`, `--mode warn` |

`install.sh` installs the four `coordinate-*` helpers into the same prefix as the binary. The toolchain versions are pinned in `mise.toml`.
