# Plan: JS to TS, scriptc 0.5.x, TUI rewrite on vercel-labs/tui

Status: plan, not started. Researched 2026-12-12.

Three workstreams. A (JS/MJS to TS) is independent. B (scriptc 0.4.16 to 0.5.2) gates C, because `tui` peers on `scriptc >=0.5.1 <0.6.0` and compiles through scriptc's `scriptc` export condition into the same native binary.

## Phase 0: Spike (gate for everything)

Before any commits, answer three questions on a scratch branch or worktree in `$HOME/.worktrees/coordinate/<keywords>`:

1. Does `scriptc@0.5.2` compile `src/main-elf.ts` with the current flags (`--npm-static effect,@cutils/sqlite,@cutils/cli --ffi node_modules/@cutils/sqlite/ffi.json`)? Count new SC diagnostics, especially SC1090 (void reads, refused spreads, `instanceof` builtins) and SC3001 (record assertions).
2. Does the macOS cross-compile still work, and with which zig? Try in order: zig 0.14.1 (current pin), then 0.16.0, then 0.17.1 (latest on mise). The 0.14.1 pin exists because zig >=0.15 allegedly lacks the `zig cc` driver scriptc 0.4.16 invokes; scriptc 0.5.x may invoke the linker differently. Also verify Linux x64 native build in CI still works.
3. Does `tui` resolve under `scriptc build`? `pnpm add tui` then a minimal `runApp` spike compiled with the repo's flags. Check whether it needs adding to `--npm-static` or resolves via its `"scriptc"` export condition, and what `scriptc coverage` reports for tui's code (dynamic-tier share matters given the 0.7.0 null-death incident).

Spike output: a short note appended to this doc or `.agents/docs/research/` with pass/fail per item and the chosen zig version.

## Phase 1: Migrate all JS/MJS to TS

Scope: 45 `.mjs` files, about 7k LOC. No `.js` or `.cjs` exist. `src/` is already TS.

- `test/*.test.mjs` and `test/parity/*.mjs` (about 5.7k LOC): rename to `.ts`. They already import `../src/*.ts` and run under `node --test` on Node 26 type stripping, so discovery keeps working. Update `BIN` in `test/parity/helpers.mjs` and any path references.
- `bin/coordinate.mjs`: rename to `.ts` (3 lines: koffi imports plus `await import("../src/main.ts")`), update `BIN` and docs.
- `scripts/build-site.mjs`, `scripts/release-tag.mjs`, `scripts/scriptc-gate.mjs`: rename to `.ts`; update `package.json` scripts (`docs:build`, `release:tag`) and CI invocations.
- `bench/merge-ab.mjs`, `bench/rawsqlite-baseline.mjs`, `bench/surfaces-bench.mjs`: rename to `.ts`; update `bench/README.md`.
- `fixtures/stub_acp_agent.mjs`: rename to `.ts`; verify the spawn path in tests and `COORDINATE_ACP_REAL_AGENT` docs still work on Node 26.
- Typing: extend `tsconfig.json` `include` to `test/`, `bench/`, `scripts/`, or add `tsconfig.test.json`. Tests are loose JS today; either fix strict errors or scope a relaxed config. `pnpm typecheck` should cover what it reasonably can.
- Docs: `CONTRIBUTING.md`, `docs/cli.md`, `AGENTS.md` references to `.mjs`.
- Verify: `pnpm install && pnpm test && pnpm lint && pnpm typecheck`. Parity tests are the spec; all must pass unchanged in behavior.
- Commit as one or a few atomic conventional commits (`refactor: rename .mjs to .ts`, then typing fixes if split).

Risk: low. Mechanical, no production code paths change.

## Phase 2: scriptc 0.4.16 to 0.5.2

- Bump pins: `mise.toml` (`github:vercel-labs/scriptc` and `zig` if Phase 0 picked a new one), `package.json` devDeps `@scriptc/runtime-darwin-arm64`, `-darwin-x64`, `-win32-x64-msvc` to 0.5.2, `.github/workflows/ci.yml` (two `npm i -g scriptc@` sites), `.github/workflows/release.yml` (`SCRIPTC_VERSION` env plus inline installs), `scripts/build-bin.sh` header comment.
- Fix new diagnostics from the 0.5.0 breaking list: SC1090 void reads and refused constructs, SC3001 record assertions, conditional spread limits. Expect a real porting pass; the codebase has hit this class before (see `scriptc-gate.mjs` comments on the 0.7.0 daemon incident).
- Regenerate `scripts/scriptc-coverage-baseline.json` with `node scripts/scriptc-gate.mjs --update` only after reviewing the diff; static-tier coverage must not silently drop.
- Verify zig: whichever version Phase 0 validated goes into `mise.toml` and the `mlugg/setup-zig` step in `release.yml` (currently pinned for the `zig cc` constraint; update the comment either way).
- Verify: `pnpm test`, `pnpm lint`, `pnpm typecheck`, `scripts/build-bin.sh`, native ELF smoke locally (CI has a native-smoke job; mirror it), then let CI run the full matrix.
- `tui` peer range is `>=0.5.1 <0.6.0`, so land on 0.5.2, not 0.5.0/0.5.1.

Risk: medium. Compiler upgrade with a known breaking list; mitigated by the coverage ratchet and native smoke.

## Phase 3: TUI rewrite on `vercel-labs/tui`

Dependency: `pnpm add tui` (pin exact; latest is 0.5.0 published 2026-12-11, docs warn the API will change before 1.0). Consider `tui@0.4.1` if 0.5.0's changelog shows instability; check before choosing.

Design direction (2026 UX, not shortcut-driven):

- Replace modal list/details/confirm/filter state machine with composed components: `Table` or `Listbox` for jobs, always-visible `Input` for filter, `Dialog` for cancel/retry confirms, details as a pane or `Tabs`, mouse wheel and click selection.
- Keybindings become named actions with the help line drawn from active bindings (tui's keybindings concept), replacing the hand-maintained footer string.
- Keep hooks: `[tui]` config commands still run on a selected job; expose them as keybinding actions or a command palette entry.
- Keep the architecture contract: reads through `readmodel.ts`, mutations through `queue.ts`, so events stay identical to the CLI. The current pure `handleKey`/`renderScreen`/`TuiState` reducer maps naturally onto tui's state-to-view model.
- Port `test/surfaces-phase4.test.mjs` TUI cases to `createTestApp` (press keys, click, read screen as text). Keep the non-TTY refusal test and the pty quit test.
- Delete the readline/raw-mode/repaint loop and the SC2020 stdin workarounds; tui owns the terminal.
- Optional follow-up, not in scope unless asked: `tui/agent` exposes the app as an MCP server, which fits coordinate's agent surfaces; evaluate separately.

Docs: rewrite the `coordinate tui` section in `docs/cli.md`.

Verify: `pnpm test` (ported TUI tests plus full suite), `pnpm lint`, `pnpm typecheck`, `scriptc coverage` gate, manual pty run, and `scripts/build-bin.sh` native smoke.

Risk: medium-high. Immature dependency (first release 2026-12-04, "experimental"), large compiled surface through scriptc. Mitigate with exact pin, thin adapter layer over readmodel/queue, and test coverage via `createTestApp`.

## Sequencing

1. Phase 0 spike (blocks B and C).
2. Phase 1 (A) can run in parallel with Phase 0 or right after; it does not depend on scriptc.
3. Phase 2 (B) after Phase 0.
4. Phase 3 (C) after Phase 2 lands green.

Each phase is an atomic set of conventional commits on its own branch/worktree; do not push or release unless asked.

## Outcome (2026-12-12)

All three phases landed.

- Phase 0: scriptc 0.5.2 compiles `src/main-elf.ts` at 99% static with zero errors; zig 0.14.1 still links every cross target (darwin-arm64, darwin-x64, windows-x64), so the pin stays. `tui@0.5.0` analyzes 100% static.
- Phase 1: all 45 `.mjs` files are `.ts`; `tsconfig.tooling.json` typechecks tests/bench/scripts/bin with relaxed strictness; `pnpm typecheck` covers both projects.
- Phase 2: scriptc 0.5.2 everywhere (mise, package.json runtime packs, CI, release). Only pre-existing-style diagnostics remained; 5 SC6014 key-order notices from tui props objects were baselined deliberately. `build-bin.sh` gained the per-arch shim copy + `SCRIPTC_TARGET` the release workflow already used.
- Phase 3: `src/tui.ts` rewritten on `tui` — toolbar with state/sort `Select`s and an always-visible filter `Input`, `Table` with mouse, details pane plus details/confirm/release `Dialog`s, keybinding help drawn from `createKeymap`, hooks as keybindings. Tests ported to `createTestApp`; all 9 pass, plus the pty quit test.
- esbuild prebundle: tried (`esbuild` flatten → `scriptc build` of the bundle) and it produced a working binary, but reverted — for this repo `src/` is small enough that scriptc's whole-program cost doesn't apply, and the bundle costs faithful per-file diagnostics for no measured gain. The only build fix kept is `build-bin.sh`'s per-arch shim copy + `SCRIPTC_TARGET` for darwin-x64, matching the release workflow.

Verified: `pnpm test` 278/278, `pnpm lint`, `pnpm typecheck`, `scripts/build-bin.sh` + smoke, coverage gate re-baselined at 99% static.
