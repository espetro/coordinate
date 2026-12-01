// ACP parity suite: the daemon-side lane against the stub agent, keeping the Python test
// names where they map (tests/test_pilot_acp.py is the real-agent pilot and stays gated
// behind COORDINATE_ACP_REAL in test/acp.test.mjs). Everything runs the real CLI and the
// real daemon as child processes against a private rig, like test/parity/helpers.mjs.

import { test } from "node:test";
import { setInterval } from "node:timers/promises";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { rig, cli, one, rows } from "./helpers.mjs";

// helpers.mjs has no waitFor; a local poller.
async function waitFor(fn, ms = 30000, step = 100) {
  const deadline = Date.now() + ms;
  const first = fn();
  if (first) {
    return first;
  }
  for await (const _tick of setInterval(step)) {
    const v = fn();
    if (v) {
      return v;
    }
    if (Date.now() > deadline) {
      return null;
    }
  }
  return null;
}

const STUB = path.resolve(import.meta.dirname, "..", "..", "fixtures", "stub_acp_agent.mjs");

function stubRig(turnMs) {
  const r = rig({ COORDINATE_LEASE_S: "2", STUB_TURN_MS: String(turnMs), STUB_CHUNKS: "5" });
  const registry = path.join(r.dir, "agents.json");
  fs.writeFileSync(registry, JSON.stringify({ stub: { command: process.execPath, args: [STUB] } }));
  return { r, registry };
}

test("test_acp_enqueue_runs_and_persists_session", { timeout: 60000 }, async () => {
  const { r, registry } = stubRig(300);
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(r.dir, "job-")));
  const out = cli(r, "enqueue", "--acp", "stub", "--cwd", cwd, "--prompt", "hi", "--registry", registry);
  assert.equal(out.status, 0, out.stderr);
  const jid = Number(out.stdout.trim());
  assert.ok(jid > 0);
  const row = one(r, "SELECT kind, payload FROM jobs WHERE id=" + jid);
  assert.equal(row.kind, "acp");
  assert.equal(JSON.parse(row.payload).agent, "stub");

  const d = spawnDaemon(r);
  try {
    const session = await waitFor(() => {
      const row2 = one(r, "SELECT payload FROM jobs WHERE id=" + jid);
      return JSON.parse(row2.payload).session;
    }, 20000);
    assert.ok(session, "sessionId should be persisted in the payload while the job runs");
    const done = await waitFor(() => {
      const st = one(r, "SELECT status FROM jobs WHERE id=" + jid);
      return st.status === "done";
    }, 30000);
    assert.ok(done, "job should reach done");
    const final = one(r, "SELECT attempts, payload FROM jobs WHERE id=" + jid);
    assert.equal(final.attempts, 1);
    assert.equal(JSON.parse(final.payload).session, session);
  } finally {
    stopDaemon(d);
  }
});

async function kill9Case(direct) {
  const { r, registry } = stubRig(6000); // long turn: the kill lands mid-turn
  if (direct) r.env.COORDINATE_NO_KEEPER = "1";
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(r.dir, "job-")));
  const out = cli(r, "enqueue", "--acp", "stub", "--cwd", cwd, "--prompt", "hi", "--registry", registry);
  assert.equal(out.status, 0, out.stderr);
  const jid = Number(out.stdout.trim());

  const d1 = spawnDaemon(r);
  let session = null;
  try {
    session = await waitFor(() => {
      const row = one(r, "SELECT payload FROM jobs WHERE id=" + jid);
      return JSON.parse(row.payload).session;
    }, 20000);
    assert.ok(session, "sessionId should be persisted before the kill");
    // the prompt is on its way: wait until the agent has begun the turn
    await waitFor(() => fs.existsSync(path.join(cwd, ".stub-acp-sessions.json")), 10000);
  } finally {
    killDaemon(d1);
  }
  const d2 = spawnDaemon(r);
  try {
    const done = await waitFor(() => {
      const st = one(r, "SELECT status FROM jobs WHERE id=" + jid);
      return st.status === "done";
    }, 60000);
    assert.ok(done, "job should reach done after the restart");
    const final = one(r, "SELECT attempts, payload FROM jobs WHERE id=" + jid);
    assert.equal(JSON.parse(final.payload).session, session, "resume keeps the same session id");
    const state = JSON.parse(fs.readFileSync(path.join(cwd, ".stub-acp-sessions.json"), "utf8"));
    assert.equal(state.sessions[session].turns_done, 1, "only one turn should count as done");
    return { final, state, session, r };
  } finally {
    stopDaemon(d2);
  }
}

// Direct lane (no keeper): the lease expires, the second daemon requeues the
// job and resumes the SAME session with session/load.
test("test_acp_kill9_daemon_restarts_same_session", { timeout: 90000 }, async () => {
  const { final, state, session, r } = await kill9Case(true);
  assert.equal(final.attempts, 2, "the requeued attempt should have run");
  assert.equal(state.sessions[session].loads, 1, "the second attempt should have session/load'ed");
  // The interruption is recorded with what the attempt ran under, so a future
  // "do not charge daemon-caused interruptions" rule can be checked from events.
  const requeued = rows(r, "SELECT data FROM events WHERE job_id=1 AND kind='requeued'").map((e) => JSON.parse(e.data));
  assert.equal(requeued.length, 1);
  assert.equal(requeued[0].reason, "lease expired");
  assert.equal(requeued[0].keeper, false);
  assert.match(requeued[0].owner, /./);
});

// Keeper lane: the agent keeps its turn, the second daemon adopts the run and
// reads the same turn's answer from the journal. No new attempt, no reload.
test("test_acp_kill9_daemon_is_adopted_same_turn", { timeout: 90000 }, async () => {
  const { final, state, session, r } = await kill9Case(false);
  assert.equal(final.attempts, 1, "an adopted job is not a new attempt");
  assert.equal(state.sessions[session].loads ?? 0, 0, "the session was not reloaded");
  const events = rows(r, "SELECT kind FROM events WHERE job_id=1").map((e) => e.kind);
  assert.ok(events.includes("run_adopted"), events.join(","));
});

test("test_acp_prompt_carries_the_mail_note", { timeout: 60000 }, async () => {
  const { r, registry } = stubRig(3000);
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(r.dir, "job-")));
  const out = cli(r, "enqueue", "--acp", "stub", "--cwd", cwd, "--prompt", "do the thing", "--registry", registry);
  assert.equal(out.status, 0, out.stderr);
  const jid = Number(out.stdout.trim());
  assert.equal(cli(r, "send", "job:" + String(jid), "ping").status, 0);
  const d = spawnDaemon(r);
  try {
    const journal = path.join(path.dirname(r.db), "runs", String(jid) + "-1", "in.ndjson");
    const text = await waitFor(() => {
      try {
        const t = fs.readFileSync(journal, "utf8");
        return t.includes("session/prompt") ? t : "";
      } catch {
        return "";
      }
    }, 20000);
    assert.ok(text, "the prompt reaches the agent");
    const prompt = text.split("\n").filter((l) => l.includes("session/prompt")).map((l) => JSON.parse(l))[0];
    const sent = prompt.params.prompt.map((b) => b.text).join("");
    assert.match(sent, /^coordinate: 1 message\(s\) waiting, run `coordinate inbox --self`\n\ndo the thing/);
  } finally {
    stopDaemon(d);
  }
});

test("test_acp_enqueue_requires_cwd_and_prompt", { timeout: 30000 }, () => {
  const { r, registry } = stubRig(100);
  const out = cli(r, "enqueue", "--acp", "stub", "--prompt", "hi", "--registry", registry);
  assert.notEqual(out.status, 0);
  assert.ok(out.stderr.includes("--cwd and --prompt are required"), out.stderr);
});

// --- daemon helpers (local: helpers.mjs startDaemon waits for readiness differently) ---
import { spawn } from "node:child_process";

function spawnDaemon(r) {
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, "..", "..", "bin", "coordinate.mjs"), "daemon"], {
    env: r.env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  return child;
}

function killDaemon(child) {
  if (child.exitCode === null) {
    child.kill("SIGKILL");
  }
}

function stopDaemon(child) {
  if (child.exitCode === null) {
    child.kill("SIGTERM");
  }
}
