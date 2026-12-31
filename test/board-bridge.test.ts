// Board bridge tests: the claim-to-job bridge, settlement fencing, and the
// outbox. Each test gets its own temp DB and a fake BoardClient, so no
// network calls happen and no board is needed.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import "koffi";
import "@cutils/sqlite/node-binding";
import { BoardError, type BoardClient, type BoardConfig, type BoardTask, type BoardClaim } from "../src/board.ts";
import type { Payload } from "../src/queue.ts";

async function freshDb() {
  process.env["COORDINATE_LEASE_S"] = "30";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-board-test-"));
  process.env["COORDINATE_DB"] = path.join(dir, "queue.db");
  process.env["COORDINATE_MACHINE"] = "bench";
  process.env["COORDINATE_CAP"] = "3";
  process.env["COORDINATE_REPO_CAP"] = "1";
  delete process.env["COORDINATE_CONFIG"];
  return await import("../src/queue.ts");
}

// A fake board client that records its calls and returns canned responses.
// It is structurally typed to BoardClient, so no real board is needed. The
// failures it raises are the real BoardError, because the bridge's fencing
// logic keys on that type.
function fakeBoard(): {
  client: BoardClient;
  claims: { task: BoardTask; claim: BoardClaim }[];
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
  const claims: { task: BoardTask; claim: BoardClaim }[] = [];
  let failNext = false;
  let failSettle = false;
  let claimLostNext = false;
  const cfg: BoardConfig = { url: "http://test/api/board", token: null, profile: null, caFile: null };
  // A claim that is over: the board's 409, with the code the bridge reads.
  const lost = (): BoardError => new BoardError(409, "claim_lost", "this claim is over", "{}");
  const unreachable = (): BoardError => new BoardError(0, "unreachable", "the board is down", "");
  const client = {
    cfg,
    async claimTask(_channel: string, _labels: Record<string, string>, _leaseS: number, _waitS: number) {
      if (failNext) {
        failNext = false;
        throw unreachable();
      }
      if (claims.length === 0) {
        return null;
      }
      return claims.shift() ?? null;
    },
    async completeTask(id: string, _claim: BoardClaim, result: string) {
      if (claimLostNext) {
        claimLostNext = false;
        throw lost();
      }
      if (failSettle) {
        throw unreachable();
      }
      completed.push({ id, result });
    },
    async failTask(id: string, _claim: BoardClaim, reason: string) {
      if (claimLostNext) {
        claimLostNext = false;
        throw lost();
      }
      if (failSettle) {
        throw unreachable();
      }
      failed.push({ id, reason });
    },
    async renewTask(id: string, _claim: BoardClaim, leaseS: number) {
      if (claimLostNext) {
        claimLostNext = false;
        throw lost();
      }
      renewed.push({ id, leaseS });
      return new Date(Date.now() + leaseS * 1000).toISOString();
    },
    async releaseTask(id: string, _claim: BoardClaim) {
      released.push(id);
    },
  };
  const api = {
    client: client as unknown as BoardClient,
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

function mkTask(id: string, text: string, labels: Record<string, string> = {}): BoardTask {
  return { id, state: "ready", epoch: 1, owner: null, needs: [], claimUntil: null, result: null, reason: null, labels, text };
}

function mkClaim(epoch: number, token: string, until: string): BoardClaim {
  return { epoch, token, until };
}

// --- taskToJob ---
test("taskToJob turns a board task into a local job", async () => {
  const { taskToJob, DEFAULT_BRIDGE } = await import("../src/board-bridge.ts");
  const task = mkTask("42", "echo hello");
  const job = taskToJob(task, DEFAULT_BRIDGE);
  assert.equal(job.kind, "cmd");
  assert.equal(job.payload.cmd, "echo hello");
  assert.equal(job.payload.board_task, "42");
});

test("taskToJob with type=agent makes an ACP job", async () => {
  const { taskToJob, DEFAULT_BRIDGE } = await import("../src/board-bridge.ts");
  const task = mkTask("7", "fix the bug", { type: "agent" });
  const job = taskToJob(task, DEFAULT_BRIDGE);
  assert.equal(job.kind, "acp");
  assert.equal(job.payload.prompt, "fix the bug");
  assert.equal(job.payload.board_task, "7");
});

// --- claimOne ---
test("claimOne claims a task and enqueues a job", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { claimOne, DEFAULT_BRIDGE } = await import("../src/board-bridge.ts");
  const board = fakeBoard();
  board.claims.push({ task: mkTask("1", "echo test"), claim: mkClaim(1, "tok", new Date(Date.now() + 900000).toISOString()) });
  const stats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null };
  const jid = await claimOne(db, board.client, DEFAULT_BRIDGE, stats);
  assert.notEqual(jid, null);
  assert.equal(stats.claimed, 1);
  // The job is in the queue with the board task id.
  const job = q.getJob(db, jid!);
  assert.notEqual(job, null);
  const payload = JSON.parse(job!.payload) as Payload;
  assert.equal(payload.board_task, "1");
  // The board task is recorded.
  const bt = q.getBoardTask(db, "1");
  assert.notEqual(bt, null);
  assert.equal(bt!.epoch, 1);
  assert.equal(bt!.state, "claimed");
});

test("claimOne returns null when the board is empty", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { claimOne, DEFAULT_BRIDGE } = await import("../src/board-bridge.ts");
  const board = fakeBoard();
  const stats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null };
  const jid = await claimOne(db, board.client, DEFAULT_BRIDGE, stats);
  assert.equal(jid, null);
  assert.equal(stats.claimed, 0);
});

test("claimOne returns null on board unreachable", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { claimOne, DEFAULT_BRIDGE } = await import("../src/board-bridge.ts");
  const board = fakeBoard();
  board.failNext = true;
  const stats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null };
  const jid = await claimOne(db, board.client, DEFAULT_BRIDGE, stats);
  assert.equal(jid, null);
  assert.notEqual(stats.lastError, null);
});

// --- settleTask ---
test("settleTask completes a board task", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { settleTask } = await import("../src/board-bridge.ts");
  const board = fakeBoard();
  q.recordBoardTask(db, "5", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const stats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null };
  const ok = await settleTask(db, board.client, "5", 1, "tok", true, "all good", stats);
  assert.equal(ok, true);
  assert.equal(stats.settled, 1);
  assert.equal(board.completed.length, 1);
  assert.equal(board.completed[0].id, "5");
  assert.equal(board.completed[0].result, "all good");
});

test("settleTask fails a board task", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { settleTask } = await import("../src/board-bridge.ts");
  const board = fakeBoard();
  q.recordBoardTask(db, "5", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const stats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null };
  const ok = await settleTask(db, board.client, "5", 1, "tok", false, "exit code 1", stats);
  assert.equal(ok, true);
  assert.equal(stats.settled, 1);
  assert.equal(board.failed.length, 1);
  assert.equal(board.failed[0].reason, "exit code 1");
});

test("settleTask marks claim_lost on 409", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { settleTask } = await import("../src/board-bridge.ts");
  const board = fakeBoard();
  board.claimLostNext = true;
  q.recordBoardTask(db, "5", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const stats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null };
  const ok = await settleTask(db, board.client, "5", 1, "tok", true, "done", stats);
  assert.equal(ok, false);
  assert.equal(stats.claimLost, 1);
  const bt = q.getBoardTask(db, "5");
  assert.equal(bt!.state, "claim_lost");
});

test("settleTask enqueues to outbox on board unreachable", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { settleTask } = await import("../src/board-bridge.ts");
  const board = fakeBoard();
  board.failSettle = true;
  q.recordBoardTask(db, "5", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const stats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null };
  const ok = await settleTask(db, board.client, "5", 1, "tok", true, "done", stats);
  assert.equal(ok, false);
  assert.equal(q.countOutbox(db), 1);
});

// --- heldClaims ---
test("heldClaims finds claimed jobs", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { heldClaims } = await import("../src/board-bridge.ts");
  q.recordBoardTask(db, "1", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  const jid = q.enqueue(db, { cmd: "echo", cwd: null, board_task: "1" });
  // Job is queued, so heldClaims should find it.
  const held = heldClaims(db);
  assert.equal(held.length, 1);
  assert.equal(held[0].jid, jid);
  assert.equal(held[0].taskId, "1");
});

test("heldClaims excludes settled tasks", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { heldClaims } = await import("../src/board-bridge.ts");
  q.recordBoardTask(db, "1", "work/", 1, "tok", new Date(Date.now() + 900000).toISOString());
  q.settleBoardTask(db, "1", 1, "completed", "done");
  const jid = q.enqueue(db, { cmd: "echo", cwd: null, board_task: "1" });
  const held = heldClaims(db);
  assert.equal(held.length, 0);
});

// --- replayOutbox ---
test("replayOutbox delivers pending writes", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { replayOutbox } = await import("../src/board-bridge.ts");
  const board = fakeBoard();
  q.enqueueOutbox(db, "complete", "1", 1, "tok", { result: "done" });
  const stats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null };
  const sent = await replayOutbox(db, board.client, stats);
  assert.equal(sent, 1);
  assert.equal(board.completed.length, 1);
  assert.equal(board.completed[0].id, "1");
  assert.equal(q.countOutbox(db), 0);
});

test("replayOutbox drops claim_lost writes", async () => {
  const q = await freshDb();
  const db = q.connect();
  const { replayOutbox } = await import("../src/board-bridge.ts");
  const board = fakeBoard();
  board.claimLostNext = true;
  q.enqueueOutbox(db, "complete", "1", 1, "tok", { result: "done" });
  const stats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null };
  const sent = await replayOutbox(db, board.client, stats);
  assert.equal(sent, 0);
  assert.equal(q.countOutbox(db), 0); // dropped, not pending
});

// --- sanitizeConfig ---
test("sanitizedConfig clamps lease and wait", async () => {
  const { sanitizedConfig } = await import("../src/board-bridge.ts");
  const cfg = { channel: "work/", labels: {}, leaseS: 99999, waitS: -5, pollS: 5, cwd: null, lane: null };
  const sane = sanitizedConfig(cfg);
  assert.equal(sane.leaseS, 3600); // clamped to board max
  assert.equal(sane.waitS, 0);     // clamped to board min
});
