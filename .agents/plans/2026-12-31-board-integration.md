# Plan: coordinate × Board — Lease-Fenced Resource Governance with Board as Coordination Surface

**Ticket**: coordinate-board-integration
**Classification**: XL (architecture extension, not rewrite)
**Quarter**: 2026-Q4
**Effort**: 4–6 focused sessions across ~2 weeks
**Repo**: `espetro/coordinate` (this plan lives in-repo per `~/rules/git-workflow.md`)

---

## Decision (implemented 2026-12-31)

Build Board integration **inside coordinate** with a **vendor-neutral provider surface** in the core. The core talks to an external task provider over a JSON-line protocol spoken by a child process, and knows no vendor at all. The Vercel Board transport, its SDK, schemas, configuration and CLI assumptions live in a separate, version-pinned adapter package.

**Spike evidence**: `.agents/docs/research/board-client-spike.md` — `node:https` with default trust anchors hits the canonical board (`https://ovhcloud.tail876c20.ts.net:8445/api/board/`) and returns `status=200` from the compiled scriptc binary. `fetch()` does not work in the compiled binary; use `node:https` / `node:http`. The official `@vercel/board` SDK (pinned at 0.88.0) works against the canonical board and against a loopback fixture that speaks the Board HTTP API.

| Constraint | Evidence |
|---|---|
| coordinate's scriptc binary can do HTTP | `/tmp/fetchspike/spikehttp` hit `http://127.0.0.1:4100/api/board/` and got `status=200` from Board |
| coordinate's scriptc binary can do HTTPS with default trust anchors | `/tmp/fetchspike/spikecurl` → `https://ovhcloud.tail876c20.ts.net:8445/api/board/` returned **status=200 bytes=184** (real Let's Encrypt chain). Use `node:https`, not `fetch()`. |
| Board token is a plain file | `~/.config/board/local/<hash>.json` → `{ url, token, handle }` (JWT, `local:user:<osuser>`) |
| Board is already deployed | **Canonical**: VPS `ovhcloud.tail876c20.ts.net:8445` (`vb serve`); **Dev**: laptop `kinosmac.tail876c20.ts.net:8445` (local `vb serve`). Default `BOARD_URL=https://ovhcloud.tail876c20.ts.net:8445/api/board` set globally; auth via Tailscale header on VPS, token file for local board |
| coordinate is the source of truth for resource admission | `src/queue.ts` (1494 lines) has weighted leases, lane subcaps, wait FIFO, TTL reaping, `spawn_audit`; `src/daemon.ts` (656 lines) has claim loop, ACP, killOrphans |

**Architecture**: coordinate keeps owning resource admission, process spawning, OOM supervision. Board becomes the **cross-device coordination surface** — task graph, epoch+token claim fencing, labels, watchers, work-log-as-thread — that coordinate's per-device SQLite cannot provide. coordinate's compiled binary talks to Board through the provider adapter over HTTP (loopback) or HTTPS (tailnet).

---

## What changed vs. the original plan

| Original plan | Revised |
|---|---|
| New `board-coordinate/executor/` package | **Vendor-neutral provider surface in core** (`src/provider.ts`, `src/provider-bridge.ts`) + separate **adapter package** `coordinate-provider-vercel-board` with pinned `@vercel/board@0.88.0` |
| Epoch+token added to coordinate `leases` table | **Board's epoch+token on provider tasks**; coordinate keeps its own lease model but adds **provider task ID as the authoritative claim fence** (if provider task is `claim_lost`, coordinate's lease is invalidated) |
| OOM governor as new component | **Extend `src/daemon.ts` killOrphans** with RSS-weighted victim selection + memory-pressure polling (future) |
| `board-run`/`board-seat` new CLIs | **coordinate gains `provider` subcommand**: `coordinate provider status|claim|flush|tasks`; existing `coordinate run`/`coordinate-seat` optionally provider-aware via `COORDINATE_PROVIDER` |
| Assay scenarios in `board-coordinate/assay/` | **Assay scenarios in `coordinate/assay/scenarios/`** (same repo, same `pnpm test` flow) |
| 4-phase migration with cutover | **2-phase**: (1) Provider surface + adapter + observability, (2) executor admission via provider task claim; coordinate daemon keeps running throughout |

---

## Target Architecture (implemented)

```
┌─────────────────────────────────────────────────────────────────┐
│  Board (single source of truth for task graph + work log)      │
│  vb serve --tailscale kinosmac.tail876c20.ts.net:8445          │
│  Backend: postgres() on VPS (timers survive restart)            │
│  Channels: work/, ops/, audit/, executor/                       │
└─────────────────────────────┬───────────────────────────────────┘
                              │ HTTPS (tailnet) / HTTP (loopback)
        ┌─────────────────────┼─────────────────────┐
        ▼                     ▼                     ▼
  ┌─────────┐           ┌─────────┐           ┌─────────┐
  │ laptop  │           │ VPS     │           │mac-mini │
  │ M4 24GB │           │ 24GB 10c│           │         │
  └────┬────┘           └────┬────┘           └────┬────┘
       │                     │                     │
       ▼                     ▼                     ▼
┌───────────────────────────────────────────────────────────────┐
│ coordinate (per device)                                       │
│  ┌──────────────┐  ┌──────────────────┐  ┌────────────────┐  │
│  │  core        │  │  provider adapter │  │  @vercel/board │  │
│  │  src/provider│◄─┤  child process   │◄─┤  SDK 0.88.0    │  │
│  │  src/queue   │  │  NDJSON protocol │  │  (pinned)      │  │
│  │  src/daemon  │  │  epoch/token     │  │                │  │
│  │  src/main    │  │  claimLost signal│  │                │  │
│  └──────────────┘  └──────────────────┘  └────────────────┘  │
└───────────────────────────────────────────────────────────────┘
```

---

## Core changes (delivered)

### 1. Vendor-neutral provider surface (`src/provider.ts`)
- `ProviderSpec`, `ProviderClaim`, `ProviderTask`, `ProviderError`
- `ProviderClient`: spawns adapter child, NDJSON over stdin/stdout, answers matched by request id, concurrent calls bounded by timeout
- `parseTask`, `parseClaim`: validate the protocol shape
- `resolveProvider()`: reads `COORDINATE_PROVIDER`, `COORDINATE_PROVIDER_COMMAND`, `COORDINATE_PROVIDER_CONFIG`; passes `BOARD_*` env through to adapter
- Known provider table maps `vercel-board` → `coordinate-provider-vercel-board` command (the core holds no vendor logic beyond this name)

### 2. Generic bridge (`src/provider-bridge.ts` renamed from `board-bridge.ts`)
- `claimOne`: claim from provider, enqueue local job, record provider task with epoch/token/lease
- `settleTask`: complete/fail with epoch/token fence, record state, replay outbox on `claim_lost`
- `renewTask`: renew lease with provider, update lease_until
- `replayOutbox`: flush pending settlements when provider comes back, drop `claim_lost` writes
- `heldClaims`: find jobs whose provider task is still `claimed` for renewal/settlement

### 3. Generic queue tables (`src/queue.ts`)
- `provider_tasks`: task_id, channel, epoch, token, lease_until, state, claimed_at, settled_at, outcome
- `provider_outbox`: kind (complete/fail/release/renew), task_id, epoch, token, payload, retry state
- Payload field `provider_task` links a local job to its provider task
- All fencing and durable-outbox logic preserved

### 4. Daemon fiber (`src/daemon.ts`)
- Provider fiber runs independently of local claim loop
- Provider outages never stall local admission
- Every provider call awaited on fiber; local turn only reads provider tables
- `claim_lost` terminates/reaps the local work

### 5. CLI (`src/main.ts`)
- `coordinate provider status|claim|flush|tasks`
- `provider status` shows configured provider, local tasks, outbox, and `tasks_available` from the provider
- With no provider configured, behavior exactly unchanged

---

## Adapter package (delivered)

### `coordinate-provider-vercel-board`
- Workspace package under `packages/coordinate-provider-vercel-board/`
- Pinned `@vercel/board@0.88.0`
- Binary: `coordinate-provider-vercel-board` (dist/adapter.js)
- Implements the core's JSON-line protocol: `claimReady`, `renew`, `release`, `complete`, `fail`, `list`
- Uses `tasks.held(epoch, token)` for the durable proof the outbox keeps
- Maps 409 `claim_lost` to protocol's `claimLost` signal
- All vendor SDK usage stays here; core never imports it
- Tests drive compiled adapter against loopback Board fixture

---

## Verified gates (all pass)

| Gate | Result |
|---|---|
| Core provider tests | 34 pass |
| Adapter package tests | 10 pass (spawns adapter against fixture) |
| Native smoke (fixture) | Compiled binary → provider verbs → adapter → SDK → loopback Board |
| Native smoke (real Board) | Compiled binary → provider verbs → adapter → SDK → canonical Board; claim → run → settle |
| scriptc coverage | 19518/19530 static (99%) |
| Lint | 0 errors, 99 warnings (pre-existing) |
| Typecheck | clean (core + adapter) |
| No provider configured | Behavior exactly unchanged |
| Assay scenarios | `coordinate-board-fixture` 3/3, `coordinate-board` 3/3 |

---

## What's next (Phase 2)

- Executor admission via provider task claim (the `executor/` channel)
- Resource-weighted claim prioritization (Board labels → lease cost)
- Multi-device task graph watchers (Board sync feed)
- OOM governor integration with provider task preemption
- `coordinate provider watch` for real-time claim/settlement events

---

## Files touched

### Core (refactored)
- `src/provider.ts` (new) — provider surface
- `src/provider-bridge.ts` (renamed from `board-bridge.ts`) — bridge logic
- `src/queue.ts` — generic provider tables, outbox, payload link
- `src/daemon.ts` — provider fiber
- `src/main.ts` — `provider` CLI group
- `src/board.ts` (deleted) — old direct HTTP client

### Tests (core)
- `test/provider-bridge.test.ts` (replaces `board-bridge.test.ts`)
- `test/provider-transport.test.ts` (new — NDJSON child-process transport)
- `test/provider-integration.test.ts` (replaces `board-integration.test.ts`)

### Adapter package
- `packages/coordinate-provider-vercel-board/package.json`
- `packages/coordinate-provider-vercel-board/tsconfig.json`
- `packages/coordinate-provider-vercel-board/tsconfig.test.json`
- `packages/coordinate-provider-vercel-board/src/adapter.ts`
- `packages/coordinate-provider-vercel-board/test/adapter.test.ts`
- `packages/coordinate-provider-vercel-board/test/fixture.ts`
- `packages/coordinate-provider-vercel-board/scripts/create-task.ts`
- `packages/coordinate-provider-vercel-board/scripts/drain-channel.ts`

### Smoke & CI
- `scripts/board-fixture.ts` — loopback Board HTTP API the SDK expects
- `scripts/board-fixture-smoke.sh` — provider verbs against fixture
- `scripts/native-smoke.sh` — full verb battery + provider fixture smoke
- `scripts/real-board-smoke.sh` — canonical Board end-to-end
- `.github/workflows/ci.yml` — builds adapter before native smoke
- `scripts/scriptc-coverage-baseline.json` — refreshed

### Docs
- `AGENTS.md` — toolchain versions
- This plan updated to match implementation
