---
"coordinate": minor
---

Session seats and drift observability: `coordinate audit` classifies resident agent sessions (queued, seated, parked, unseated-t3, ad-hoc) from the process table and the queue's own rows; `[observability] mode = "full"` in config.toml makes the daemon audit on a tick and emit `session_drift` events when unseated sessions appear (default `queue-only`). `coordinate run --fail-fast --label` takes a seat and refuses instead of queueing when the device budget is full, which is what the new T3 provider seat wrapper (`scripts/coordinate-seat`, installer `coordinate-seat-install`) uses so every T3 session holds a lease for its lifetime.
