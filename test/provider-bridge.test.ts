// Provider bridge tests: the claim-to-job bridge, settlement fencing, and the
// outbox. Each test gets its own temp DB and a fake provider client, so no
// network calls happen and no provider is needed.
//
// The fake is structurally typed to ProviderClient, so the bridge is exercised
// through the same interface a real adapter answers.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import "koffi";
import "@cutils/sqlite/node-binding";
import { ProviderError, type ProviderClient, type ProviderClaim, type ProviderTask } from "../src/provider.ts";
import type { Payload } from "../src/queue.ts";

async function freshDb() {
  process.env["COORDINATE_LEASE_S"] = "30";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-provider-test-"));
  process.env["COORDINATE_DB"] = path.join(dir, "queue.db");
  process.env["COORDINATE_MACHINE"] = "bench";
  process.env["COORDINATE_CAP"] = "3";
  process.env["COORDINATE_REPO_CAP"] = "1";
  delete process.env["COORDINATE_CONFIG"];
  return await import("../src/queue.ts");
}

// A fake provider client that records its calls and returns canned responses.
// It is structurally typed to ProviderClient, so no real provider is needed.
// The failures it raises are the real ProviderError, because the bridge's
// fencing logic keys on that type.
function fakeProvider(): {
  client: ProviderClient;
  claims: { task: ProviderTask; claim: ProviderClaim }[];
  completed: { id: string; result: string }[];
  failed: { id: string; reason: string }[];
  renewed: { id: string; leaseS: number }[];
  released: string[];
  failNext: boolean;
  failSettle: boolean;
  claimLostNext: boolean;
} {
  const completed: { id: string; result: string }[] = [];
  const failed: { id: string; reason: string }[] = [];
  const renewed: { id: string; leaseS: number }[] = [];
  const released: string[] = [];
  const claims: { task: ProviderTask; claim: ProviderClaim }[] = [];
  let failNext = false;
  let failSettle = false;
  let claimLostNext = false;
  // A claim that is over: the provider's 409, with the code the bridge reads.
  const lost = (): ProviderError => new ProviderError("claim_lost", "this claim is over", true, 409);
  const unreachable = (): ProviderError => new ProviderError("unreachable", "the provider is down", false, null);
  const client = {
    async claimReady(_scope: string, _labels: Record<string, string>, _leaseS: number, _waitS: number) {
      if (failNext) {
        failNext = false;
        throw unreachable();
      }
      if (claims.length === 0) {
        return null;
      }
      return claims.shift() ?? null;
    },
    async complete(id: string, _claim: ProviderClaim, result: string) {
      if (claimLostNext) {
        claimLostNext = false;
        throw lost();
      }
      if (failSettle) {
        throw unreachable();
      }
      completed.push({ id, result });
    },
    async fail(id: string, _claim: ProviderClaim, reason: string) {
      if (claimLostNext) {
        claimLostNext = false;
        throw lost();
      }
      if (failSettle) {
        throw unreachable();
      }
      failed.push({ id, reason });
    },
    async renew(id: string, _claim: ProviderClaim, leaseS: number) {
      if (claimLostNext) {
        claimLostNext = false;
        throw lost();
      }
      if (failSettle) {
        throw unreachable();
      }
      renewed.push({ id, leaseS });
      return new Date(Date.now() + leaseS * 1000).toISOString();
    },
    async release(id: string, _claim: ProviderClaim) {
      released.push(id);
    },
  };
  const api = {
    client: client as unknown as ProviderClient,
    claims,
    completed,
    failed,
    renewed,
    released,
    get failNext() { return failNext; },
    set failNext(v: boolean) { failNext = v; },
    get failSettle() { return failSettle; },
    set failSettle(v: boolean) { failSettle = v; },
    get claimLostNext() { return claimLostNext; },
    set claimLostNext(v: boolean) { claimLostNext = v; },
  };
  return api;
}

function mkTask(id: string, text: string, labels: Record<string, string> = {}): ProviderTask {
  return { id, state: "ready", epoch: 1, owner: null, needs: [], claimUntil: null, result: null, reason: null, labels, text };
}

function mkClaim(epoch: number, token: string, until: string): ProviderClaim {
  return { epoch, token, until };
}

const STATS = () => ({ claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null });

// --- taskToJob ---
test("taskToJob turns a provider task into a local job", async () => {
  const { taskToJob, DEFAULT_BRIDGE } = await import("../src/provider-bridge.ts");
  const task = mkTask("42", "echo hello");
  const job = taskToJob(task, DEFAULT_BRIDGE);
  assert.equal(job.kind, "cmd");
  assert.equal(job.payload.cmd, "echo hello");
  assert.equal(job.payload.provider_task, "42");
});

test("taskToJob with type=agent makes an ACP job", async () => {
  const { taskToJob, DEFAULT_BRIDGE } = await import("../src/provider-bridge.ts");
  const task = mkTask("7", "fix the bug", { type: "agent" });
  const job = taskToJob(task, DEFAULT_BRIDGE);
  assert.equal(job.kind, "acp");
  assert.equal(job.payload.prompt, "fix the bug");
  assert.equal(job.payload.provider_task, "7");
});

// --- claimOne ---
test("claimOne claims a task and enqueues a job", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { claimOne, DEFAULT_BRIDGE } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  provider.claims.push({ task: mkTask("1", "echo test"), claim: mkClaim(1, "tok", new Date(Date.now() + 900000).toISOString()) });
  const stats = STATS();
  const jid = await claimOne(db, provider.client, DEFAULT_BRIDGE, stats);
  assert.notEqual(jid, null);
  assert.equal(stats.claimed, 1);
  // The job is in the queue with the provider task id.
  const job = q.getJob(db, jid!);
  assert.notEqual(job, null);
  const payload = JSON.parse(job!.payload) as Payload;
  assert.equal(payload.provider_task, "1");
  // The provider task is recorded.
  const pt = q.getProviderTask(db, "1");
  assert.notEqual(pt, null);
  assert.equal(pt!.epoch, 1);
  assert.equal(pt!.state, "claimed");
});

test("claimOne returns null when the provider has no work", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { claimOne, DEFAULT_BRIDGE } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  const stats = STATS();
  const jid = await claimOne(db, provider.client, DEFAULT_BRIDGE, stats);
  assert.equal(jid, null);
  assert.equal(stats.claimed, 0);
});

test("claimOne returns null on provider unreachable", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { claimOne, DEFAULT_BRIDGE } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  provider.failNext = true;
  const stats = STATS();
  const jid = await claimOne(db, provider.client, DEFAULT_BRIDGE, stats);
  assert.equal(jid, null);
  assert.notEqual(stats.lastError, null);
});

// --- settleTask ---
test("settleTask completes a provider task", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { settleTask } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  q.recordProviderTask(db, "5", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const stats = STATS();
  const ok = await settleTask(db, provider.client, "5", 1, "tok", true, "all good", stats);
  assert.equal(ok, true);
  assert.equal(stats.settled, 1);
  assert.equal(provider.completed.length, 1);
  assert.equal(provider.completed[0].id, "5");
  assert.equal(provider.completed[0].result, "all good");
});

test("settleTask fails a provider task", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { settleTask } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  q.recordProviderTask(db, "5", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const stats = STATS();
  const ok = await settleTask(db, provider.client, "5", 1, "tok", false, "exit code 1", stats);
  assert.equal(ok, true);
  assert.equal(stats.settled, 1);
  assert.equal(provider.failed.length, 1);
  assert.equal(provider.failed[0].reason, "exit code 1");
});

test("settleTask marks claim_lost on 409", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { settleTask } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  provider.claimLostNext = true;
  q.recordProviderTask(db, "5", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const stats = STATS();
  const ok = await settleTask(db, provider.client, "5", 1, "tok", true, "done", stats);
  assert.equal(ok, false);
  assert.equal(stats.claimLost, 1);
  const pt = q.getProviderTask(db, "5");
  assert.equal(pt!.state, "claim_lost");
});

test("settleTask enqueues to outbox on provider unreachable", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { settleTask } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  provider.failSettle = true;
  q.recordProviderTask(db, "5", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const stats = STATS();
  const ok = await settleTask(db, provider.client, "5", 1, "tok", true, "done", stats);
  assert.equal(ok, false);
  assert.equal(q.countOutbox(db), 1);
});

// --- renewTask ---
test("renewTask extends the claim and records the new lease", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { renewTask } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  q.recordProviderTask(db, "1", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const result = await renewTask(db, provider.client, "1", 1, "tok", 900);
  assert.equal(result, "renewed");
  assert.equal(provider.renewed.length, 1);
});

test("renewTask reports a lost claim", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { renewTask } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  provider.claimLostNext = true;
  q.recordProviderTask(db, "1", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const result = await renewTask(db, provider.client, "1", 1, "tok", 900);
  assert.equal(result, "lost");
  const pt = q.getProviderTask(db, "1");
  assert.equal(pt!.state, "claim_lost");
});

test("renewTask reports unreachable without losing the claim", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { renewTask } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  provider.failSettle = true;
  q.recordProviderTask(db, "1", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const result = await renewTask(db, provider.client, "1", 1, "tok", 900);
  assert.equal(result, "unreachable");
  // The claim is still held: a provider outage must not stop local work.
  const pt = q.getProviderTask(db, "1");
  assert.equal(pt!.state, "claimed");
});

// --- heldClaims ---
test("heldClaims finds claimed jobs", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { heldClaims } = await import("../src/provider-bridge.ts");
  q.recordProviderTask(db, "1", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const jid = q.enqueue(db, { cmd: "echo", cwd: null, provider_task: "1" });
  // Job is queued, so heldClaims should find it.
  const held = heldClaims(db);
  assert.equal(held.length, 1);
  assert.equal(held[0].jid, jid);
  assert.equal(held[0].taskId, "1");
});

test("heldClaims excludes settled tasks", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { heldClaims } = await import("../src/provider-bridge.ts");
  q.recordProviderTask(db, "1", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  q.settleProviderTask(db, "1", 1, "completed", "done");
  const jid = q.enqueue(db, { cmd: "echo", cwd: null, provider_task: "1" });
  const held = heldClaims(db);
  assert.equal(held.length, 0);
});

// --- replayOutbox ---
test("replayOutbox delivers pending writes", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { replayOutbox } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  q.enqueueOutbox(db, "complete", "1", 1, "tok", { result: "done" });
  const stats = STATS();
  const sent = await replayOutbox(db, provider.client, stats);
  assert.equal(sent, 1);
  assert.equal(provider.completed.length, 1);
  assert.equal(provider.completed[0].id, "1");
  assert.equal(q.countOutbox(db), 0);
});

test("replayOutbox drops claim_lost writes", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { replayOutbox } = await import("../src/provider-bridge.ts");
  const provider = fakeProvider();
  provider.claimLostNext = true;
  q.enqueueOutbox(db, "complete", "1", 1, "tok", { result: "done" });
  const stats = STATS();
  const sent = await replayOutbox(db, provider.client, stats);
  assert.equal(sent, 0);
  assert.equal(q.countOutbox(db), 0); // dropped, not pending
});

// --- sanitizeConfig ---
test("sanitizedConfig clamps lease and wait", async () => {
  const { sanitizedConfig } = await import("../src/provider-bridge.ts");
  const cfg = { scope: "work/", labels: {}, leaseS: 99999, waitS: -5, pollS: 5, cwd: null, lane: null };
  const sane = sanitizedConfig(cfg);
  assert.equal(sane.leaseS, 3600); // clamped to the provider's max
  assert.equal(sane.waitS, 0);     // clamped to the provider's min
});
