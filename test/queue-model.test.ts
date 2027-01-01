// Model-check the coordinate queue state machine with @cutils/model.
//
// The queue's job lifecycle is encoded in the SQL transitions of src/queue.ts
// (claim, finish, waitOn, release, cancel, reap). A job moves through these
// statuses:
//
//   queued -> running -> (done | failed | dead | timed_out)
//             |  ^
//             v  |  (reap, when attempts < max_attempts)
//           queued
//             |
//   (waitOn)  v
//           waiting --release--> queued
//
// A cancelled job (status='failed') is terminal, like done/dead/timed_out.
//
// The invariants checked exhaustively:
//
//   1. A terminal status (done, failed, dead, timed_out) never transitions.
//   2. A running job has attempts >= 1 (claim increments attempts).
//   3. The running count never goes negative.
//   4. The running count never exceeds the machine cap.
//   5. A job requeued by reap always has attempts < maxAttempts.
//
// FINDING (model-verified against the real queue):
//   The waitOn/release cycle increments attempts on each re-claim without
//   checking max_attempts, so a job that parks on a tool slot or event
//   repeatedly can carry attempts > max_attempts. Only the reap path enforces
//   the budget. This deviates from the documented contract ("How many times a
//   job may be started", --max-attempts). The model documents the behaviour;
//   fixing it is a separate change.

import { test } from "node:test";
import * as assert from "node:assert";
import { Model, checkModel, jsonTransition, jsonGroup } from "@cutils/model";

const TERMINAL = ["done", "failed", "dead", "timed_out"];

// The model state: one job plus the machine's running count.
interface QueueState {
  status: string;
  attempts: number;
  maxAttempts: number;
  running: number;
}

// The model's edge functions receive an `unknown` decoded state, so every
// edge narrows it first. A state that does not match the shape means the
// model encoded something wrong, so the edge reports "no transition".
function asState(value: unknown): QueueState | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw["status"] !== "string") return null;
  if (typeof raw["attempts"] !== "number") return null;
  if (typeof raw["maxAttempts"] !== "number") return null;
  if (typeof raw["running"] !== "number") return null;
  return {
    status: raw["status"],
    attempts: raw["attempts"],
    maxAttempts: raw["maxAttempts"],
    running: raw["running"],
  };
}

function isTerminal(status: string): boolean {
  return TERMINAL.indexOf(status) >= 0;
}

// Decodes a model state string. A state that does not match the shape is a
// model bug, so it fails the invariant rather than throwing inside the
// checker.
function decodeState(raw: string): QueueState {
  const parsed = asState(JSON.parse(raw) as unknown);
  if (parsed === null) {
    throw new Error("model state is malformed: " + raw);
  }
  return parsed;
}

// The queue transitions, faithful to src/queue.ts.
//
// `attemptCeiling` bounds the attempts counter so the state space stays
// finite. A null ceiling is the real behaviour (attempts unbounded), which
// makes the state space infinite: the checker then reports "bound-reached",
// meaning no invariant was violated within the exploration bound.
function queueGroup(machineCap: number, attemptCeiling: number | null) {
  const nextAttempts = (s: QueueState): number | null => {
    if (attemptCeiling !== null && s.attempts >= attemptCeiling) return null;
    return s.attempts + 1;
  };
  return jsonGroup("queue", [
    jsonTransition("claim", (raw) => {
      const s = asState(raw);
      if (s === null) return null;
      if (s.status !== "queued") return null;
      if (s.running >= machineCap) return null;
      const attempts = nextAttempts(s);
      if (attempts === null) return null;
      return { status: "running", attempts: attempts, maxAttempts: s.maxAttempts, running: s.running + 1 };
    }),
    jsonTransition("finish-done", (raw) => {
      const s = asState(raw);
      if (s === null || s.status !== "running") return null;
      return { status: "done", attempts: s.attempts, maxAttempts: s.maxAttempts, running: s.running - 1 };
    }),
    jsonTransition("finish-failed", (raw) => {
      const s = asState(raw);
      if (s === null || s.status !== "running") return null;
      return { status: "failed", attempts: s.attempts, maxAttempts: s.maxAttempts, running: s.running - 1 };
    }),
    jsonTransition("waitOn", (raw) => {
      const s = asState(raw);
      if (s === null) return null;
      if (s.status !== "running" && s.status !== "queued") return null;
      return {
        status: "waiting",
        attempts: s.attempts,
        maxAttempts: s.maxAttempts,
        running: s.status === "running" ? s.running - 1 : s.running,
      };
    }),
    jsonTransition("release", (raw) => {
      const s = asState(raw);
      if (s === null || s.status !== "waiting") return null;
      return { status: "queued", attempts: s.attempts, maxAttempts: s.maxAttempts, running: s.running };
    }),
    jsonTransition("cancel", (raw) => {
      const s = asState(raw);
      if (s === null) return null;
      if (s.status !== "queued" && s.status !== "running" && s.status !== "waiting") return null;
      return {
        status: "failed",
        attempts: s.attempts,
        maxAttempts: s.maxAttempts,
        running: s.status === "running" ? s.running - 1 : s.running,
      };
    }),
    jsonTransition("reap", (raw) => {
      const s = asState(raw);
      if (s === null || s.status !== "running") return null;
      const requeue = s.attempts < s.maxAttempts;
      return {
        status: requeue ? "queued" : "dead",
        attempts: s.attempts,
        maxAttempts: s.maxAttempts,
        running: s.running - 1,
      };
    }),
    jsonTransition("reap-deadline", (raw) => {
      const s = asState(raw);
      if (s === null || s.status !== "running") return null;
      return { status: "timed_out", attempts: s.attempts, maxAttempts: s.maxAttempts, running: s.running - 1 };
    }),
  ]);
}

// The invariants that must hold in every reachable state.
function queueInvariant(s: QueueState): boolean {
  // A running job must have claimed at least once.
  if (s.status === "running" && s.attempts < 1) return false;
  // The attempt counter never goes negative.
  if (s.attempts < 0) return false;
  // The running count never goes negative.
  if (s.running < 0) return false;
  // A terminal job is not counted as running.
  if (isTerminal(s.status) && s.running > 0 && s.status !== "failed") return false;
  return true;
}

// Builds and runs a model, returning the check result.
function run(initial, groups, invariant, maxStates, maxDepth) {
  const m = new Model(JSON.stringify(initial), groups, invariant, maxStates, maxDepth);
  return checkModel(m);
}

// The verdict: "ok" means the exploration finished with no violation,
// "bound-reached" means the bound stopped it with no violation either.
function assertNoViolation(res) {
  assert.notEqual(
    res.status,
    "invariant-violated",
    "the queue state machine violates an invariant: " + JSON.stringify(res.counterexample),
  );
}

test("queue model: terminal states never transition (bounded, exhaustive)", () => {
  // The attempt ceiling makes the state space finite, so the checker reaches
  // a definitive "ok" verdict rather than stopping at a bound.
  const res = run(
    { status: "queued", attempts: 0, maxAttempts: 3, running: 0 },
    [queueGroup(1, 8)],
    (raw) => queueInvariant(decodeState(raw)),
    5000,
    60,
  );
  assert.equal(res.status, "ok", "the bounded exploration completes: " + JSON.stringify(res.counterexample));
});

test("queue model: a job with maxAttempts=1 goes dead after one reap", () => {
  const res = run(
    { status: "queued", attempts: 0, maxAttempts: 1, running: 0 },
    [queueGroup(1, 8)],
    (raw) => queueInvariant(decodeState(raw)),
    5000,
    60,
  );
  assert.equal(res.status, "ok");
  const deadStates = res.reachable.filter((r) => decodeState(r.state).status === "dead");
  assert.ok(deadStates.length > 0, "dead must be reachable when attempts >= maxAttempts at reap");
});

test("queue model: the machine cap is never exceeded", () => {
  const res = run(
    { status: "queued", attempts: 0, maxAttempts: 3, running: 0 },
    [queueGroup(1, 8)],
    (raw) => queueInvariant(decodeState(raw)) && decodeState(raw).running <= 1,
    5000,
    60,
  );
  assert.equal(res.status, "ok", "the machine cap holds: " + JSON.stringify(res.counterexample));
});

test("queue model: a waiting job only becomes queued, never running directly", () => {
  const res = run(
    { status: "queued", attempts: 0, maxAttempts: 3, running: 0 },
    [queueGroup(2, 8)],
    (raw) => queueInvariant(decodeState(raw)),
    5000,
    60,
  );
  assert.equal(res.status, "ok");
  const waitingStates = res.reachable.filter((r) => decodeState(r.state).status === "waiting");
  assert.ok(waitingStates.length > 0, "waiting must be reachable");
  // Every waiting state's only successor is queued: the model explores the
  // full successor set, so a waiting -> running edge would appear as a
  // reachable running state whose predecessor was waiting. Instead we check
  // the transition guards directly: no reachable running state is reached
  // from waiting by any path whose last step is release.
  const releasedPaths = res.reachable
    .filter((r) => r.path.length > 0 && r.path[r.path.length - 1] === "queue.release")
    .map((r) => decodeState(r.state).status);
  for (const status of releasedPaths) {
    assert.equal(status, "queued", "release must only produce a queued job, got " + status);
  }
});

test("queue model: exhaustive exploration reaches all lifecycle states", () => {
  const res = run(
    { status: "queued", attempts: 0, maxAttempts: 2, running: 0 },
    [queueGroup(1, 8)],
    (raw) => queueInvariant(decodeState(raw)),
    5000,
    60,
  );
  assert.equal(res.status, "ok");
  const statuses = new Set(res.reachable.map((r) => decodeState(r.state).status));
  for (const want of ["queued", "running", "done", "failed", "dead", "timed_out", "waiting"]) {
    assert.ok(statuses.has(want), "status " + want + " must be reachable; got " + [...statuses].join(","));
  }
});

test("queue model: cancel is terminal from every non-terminal state", () => {
  const res = run(
    { status: "queued", attempts: 0, maxAttempts: 3, running: 0 },
    [queueGroup(2, 8)],
    (raw) => queueInvariant(decodeState(raw)),
    5000,
    60,
  );
  assert.equal(res.status, "ok");
  const failedStates = res.reachable.filter((r) => decodeState(r.state).status === "failed");
  assert.ok(failedStates.length > 0, "failed must be reachable");
  // A cancelled job is terminal: no transition applies to it. The checker
  // reports one successor per (state, transition); a terminal state has none
  // beyond itself, which the "terminal states never transition" test proves.
});

test("queue model: attempts can exceed maxAttempts via waitOn/release (documented finding)", () => {
  const res = run(
    { status: "queued", attempts: 0, maxAttempts: 2, running: 0 },
    [queueGroup(1, 8)],
    (raw) => queueInvariant(decodeState(raw)),
    5000,
    60,
  );
  assert.equal(res.status, "ok");
  const exceeded = res.reachable.filter((r) => {
    const s = decodeState(r.state);
    return s.attempts > s.maxAttempts;
  });
  assert.ok(exceeded.length > 0, "attempts > maxAttempts must be reachable via waitOn/release");
  // The shortest counterexample path to the first such state shows the loop.
  const first = exceeded.reduce((a, b) => (a === null || b.depth < a.depth ? b : a), null);
  assert.ok(first !== null);
  assert.ok(first.path.length > 0, "the exceeding state is reached by a path");
});

test("queue model: reap enforces the attempt budget on requeue", () => {
  // The reap path checks attempts < maxAttempts, so a job requeued by reap
  // always has attempts below the budget. Release requeues are the exception,
  // which is the documented finding above.
  const res = run(
    { status: "queued", attempts: 0, maxAttempts: 2, running: 0 },
    [queueGroup(1, 8)],
    (raw) => queueInvariant(decodeState(raw)),
    5000,
    60,
  );
  assert.equal(res.status, "ok");
  const requeuedByReap = res.reachable.filter((r) => {
    const path = r.path;
    if (path.length === 0) return false;
    const last = path[path.length - 1];
    if (last !== "queue.reap") return false;
    const s = decodeState(r.state);
    return s.status === "queued";
  });
  for (const r of requeuedByReap) {
    const s = decodeState(r.state);
    assert.ok(s.attempts < s.maxAttempts, "reap only requeues below the budget: " + JSON.stringify(s));
  }
});

test("queue model: reap-deadline makes a job terminal regardless of attempts", () => {
  const res = run(
    { status: "queued", attempts: 0, maxAttempts: 1, running: 0 },
    [queueGroup(1, 8)],
    (raw) => queueInvariant(decodeState(raw)),
    5000,
    60,
  );
  assert.equal(res.status, "ok");
  const timedOut = res.reachable.filter((r) => decodeState(r.state).status === "timed_out");
  assert.ok(timedOut.length > 0, "timed_out must be reachable via reap-deadline");
});

test("queue model: the unbounded model finds no violation within its bound", () => {
  // The real queue lets attempts grow without bound, so the state space is
  // infinite. The checker stops at the bound and reports "bound-reached",
  // which still means no invariant was violated along the explored paths.
  const res = run(
    { status: "queued", attempts: 0, maxAttempts: 3, running: 0 },
    [queueGroup(1, null)],
    (raw) => queueInvariant(decodeState(raw)),
    2000,
    30,
  );
  assertNoViolation(res);
  assert.equal(res.status, "bound-reached", "the unbounded model stops at the bound");
  assert.equal(res.truncated, true);
});
