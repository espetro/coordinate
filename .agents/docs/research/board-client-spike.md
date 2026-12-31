# Spike: scriptc binary talking to a Vercel Board

**Date**: 2026-12-31
**Question**: can coordinate's compiled (scriptc) binary act as a Board client, or must Board integration live outside the binary?

**Verdict**: yes. `node:https` and `node:http` both work from the compiled artifact, with default trust anchors against the canonical board. Board integration goes inside coordinate.

## What was tested

Probes live in `/tmp/fetchspike/` (scratch, may be gone). Each was compiled with `scriptc build` and run as the compiled binary, not through Node.

| Probe | Target | Result |
|---|---|---|
| `spikehttp` | `http://127.0.0.1:4100/api/board/` | `status=200`, board discovery JSON |
| `spikecurl` | `https://ovhcloud.tail876c20.ts.net:8445/api/board/` (default anchors) | `status=200 bytes=184` |
| `spikeca4` | same host, explicit `ca: /etc/ssl/cert.pem` | `status=200 bytes=184` |
| `spikecurl` (control) | same host under plain Node 26 | `status=200`, same body |
| `spikeinsec` | `https://example.com/` with `rejectUnauthorized:false` | `status=200 bytes=577` |
| `spikehttps` / `spikeca3` | `https://example.com/` with default anchors and with explicit CA | fails, `unable to verify the first certificate` |
| plain Node control | `https://example.com/` with explicit CA | fails, `unable to get local issuer certificate` |
| `spike` | `fetch("https://example.com/")` in the compiled binary | `TypeError: fetch failed` |

## What the results mean

The canonical board's certificate is a Let's Encrypt chain (`issuer=C=US, O=Let's Encrypt, CN=YE2`, `notAfter=Feb 11 01:19:43 2027 GMT`). scriptc verifies it with default anchors. The `example.com` failures are a **host** CA and proxy problem: plain Node 26 fails on the same URL with the same CA file, so nothing here says scriptc lacks CA support.

Two transport facts that shape the implementation:

- **`node:https` works, global `fetch()` does not.** The compiled binary's `fetch` fails outright on TLS. Use `node:https` and `node:http`.
- **`node:https.Agent` rejects TLS options in scriptc.** The compiler fences `ca` and `rejectUnauthorized` off an agent; they belong on the request options. Default anchors need no `ca` at all for the canonical board.

## Board deployment facts (measured)

- Canonical board: VPS `ovhcloud.tail876c20.ts.net:8445`, `vb serve --dir /opt/board/data/board --tailscale ...`, running as the `web-ser` user from `/opt/board/app`.
- Dev board: laptop `kinosmac.tail876c20.ts.net:8445`, `vb serve` from `board-coordinate/.board`.
- `BOARD_URL=https://ovhcloud.tail876c20.ts.net:8445/api/board` is set globally in this environment.
- Auth on the VPS board is by Tailscale header (`tailscale:user:josocjoq@pm.me`); the local board uses a signed token file at `~/.config/board/local/<hash>.json` shaped `{ url, token, handle }`.
- `tailscale serve status` shows the 8445 proxy pointing at `127.0.0.1:4100` on both hosts.

## Consequences for the plan

1. `src/board.ts` in coordinate can use `node:https` with default anchors, or `node:http` for loopback. No CA plumbing needed for the canonical board; keep `BOARD_CA_FILE` only as an escape hatch.
2. Board can be a dependency of the daemon rather than an external bridge process.
3. The Board API surface coordinate needs is small: `GET /`, `GET /tasks`, `POST /tasks/claim`, `POST /tasks/:id/renew`, `POST /tasks/:id/complete`, `POST /tasks/:id/fail`, `GET /events`.

---

## Addendum (2026-12-31, after the provider refactor)

The spike's conclusion 2 ("Board can be a dependency of the daemon rather than an external bridge process") was **overturned** by the implementation. The shape that shipped is different, and the reason matters.

### Why the SDK cannot live in the core

The official `@vercel/board` SDK (pinned at 0.88.0) is Node-oriented. It needs `globalThis.fetch`, `btoa`, `crypto.subtle` and `AbortSignal`, none of which exist in the scriptc-compiled static binary. The spike proved `node:https` works from the artifact, but re-implementing the Board's API surface by hand inside the core is exactly the maintenance burden the SDK exists to remove: every Board release would need a matching core change.

### The shape that shipped

The core spawns the adapter as a child process and speaks newline-delimited JSON over its stdin and stdout. The adapter holds the vendor's SDK; the core holds the protocol.

```
coordinate (compiled binary)          adapter (node)          board
  ProviderClient ──NDJSON──> adapter ──@vercel/board──> board
```

This is the same shape the ACP lane already uses (`src/acp.ts`: a piped child, ndjson over its stdio), so the compiler support is already proven in this codebase.

### Measured facts about the SDK (0.88.0)

| Fact | Detail |
|---|---|
| Client construction | `board()` picks the self-hosted HTTP backend when `BOARD_URL` is set. Without it, the SDK targets Vercel's own board for the team, which is not what an adapter wants, so the adapter requires `BOARD_URL`. |
| Claim | `board.tasks.claim({ channel, label, lease, wait })` returns a `ClaimedTask` or `null`. |
| Claim shape | `ClaimedTask` carries `epoch`, `token`, `until`, `task`, plus fenced `renew`, `release`, `complete`, `fail`. |
| Reconstructing a held claim | `board.tasks.held(taskId, { epoch, token })` rebuilds the claim from persisted proof. This is what makes the durable local outbox possible: the core stores the epoch and token and can settle later from another process. |
| Listing | `board.tasks.list({ channel, limit })` returns thread summaries. The task itself is the summary's root message (`summary.message`), not the summary. |
| Lost claim | A 409 with code `claim_lost`. The SDK raises it as a `BoardError` (with `status`) when the board answered, and as an `HttpError` when the handle refused. The adapter checks both. |
| Discovery | The board's discovery document must name its own URL in `audience`, or the SDK refuses it with `wrong_audience`. A fixture that omits `audience` fails before any task route is reached. |
| Node entry point | The package's `node` export condition resolves to `dist/index.node.mjs`; the default export has no Node environment and cannot pick a backend. |

### Consequence for the plan

1. The core keeps no Board transport, no SDK, no schemas and no Board configuration. The only Board-specific thing it holds is the name of the command that starts the adapter.
2. The adapter is a separate workspace package with the SDK pinned in its own `dependencies`, so the SDK moves on Board releases and the core never does.
3. The Board HTTP routes coordinate needs are still the small set the spike listed, but they are now the SDK's business, not coordinate's.
